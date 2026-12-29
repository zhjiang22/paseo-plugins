import { languageName } from "./locales";
import { currentLanguage, onTextChange } from "../shared/i18n";
import { t } from "../shared/text";
import { FINDING_CATEGORIES, suggestionReportSchema, type ActionFeedback, type FindingCategory, type FindingSeverity, type OverviewDays, type SuggestionAction, type SuggestionEvidence, type SuggestionJob, type SuggestionReport } from "../shared/insight-overview";
import type { FindingFeedback, InsightJob } from "../shared/insights";
import { excerptText } from "../shared/evidence";
import { z, type ZodType } from "zod";
import { InsightReportError, parseInsightOutput, redactSecrets, redactStrings, schemaIssues } from "./insight-analysis";
import { deviceZone } from "./analytics";
import { localDayStart, reportTime } from "./insight-overview";
import { statsLocalDay, type StatsZone } from "./stats-types";

export const MAX_SUGGESTION_REPORTS = 60;
export const MAX_SUGGESTION_PROMPT_CHARACTERS = 120000;
/** Closed actions of earlier sets the prompt shows (#66), newest first, within EARLIER_CHARACTERS of the data. */
export const MAX_EARLIER_ACTIONS = 12;
const DATA_CHARACTERS = 112000, EARLIER_CHARACTERS = 12000;
const DAY = 86400000;
const stamp = (value: string) => Number.isFinite(Date.parse(value)) ? Date.parse(value) : 0;
const safeText = (value: string, maximum: number) => excerptText(redactSecrets(value), maximum).text;
const statusOf = (job: InsightJob, id: string): FindingFeedback["status"] => job.findingFeedback?.[id]?.status ?? "open";
const serialize = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");

export interface SuggestionContextReport {
  ref: string; jobId: string; agentId: string; agentTitle: string; projectName: string; model: string; at: string;
  health: "healthy" | "watch" | "blocked"; summary: string;
  findings: { ref: string; id: string; severity: FindingSeverity; category: FindingCategory; status: FindingFeedback["status"]; title: string; detail: string; recommendation: string }[];
  strengths: string[]; nextActions: string[];
}
/**
 * An action of an earlier suggestion set that the user marked done or dismissed (#66): what it asked, where, when the
 * user closed it, and the refs of this prompt's reports and findings it cited (those outside the sample are left out).
 */
export interface SuggestionContextEarlier {
  title: string; why: string; scope: SuggestionAction["scope"]; projects: string[];
  status: Extract<ActionFeedback["status"], "done" | "dismissed">; at: string; evidence: string[];
}
export interface SuggestionContext {
  window: SuggestionJob["window"];
  basis: string[];
  /** Newest source report, independent of the priority ordering used in the prompt. */
  parentJob: InsightJob | null;
  reports: SuggestionContextReport[];
  earlier: SuggestionContextEarlier[];
  references: Record<string, SuggestionEvidence>;
  aggregates: {
    sourceReports: number; sourceAgents: number;
    categories: { category: FindingCategory; high: number; medium: number; low: number; open: number; resolved: number; falsePositive: number }[];
    projects: { name: string; reports: number; openFindings: number; highOpen: number; resolved: number }[];
  };
  truncated: boolean;
  eligible: boolean;
  reason: string;
}

/**
 * The device's clock for a suggestion window: the requesting client's (manual), else the zone a client reported last
 * (automatic work, DeviceZone). Either may be missing.
 */
export interface SuggestionClock { timeZone?: string | null; utcOffsetMinutes?: number | null }
/** The zone a clock resolves to (deviceZone); null: none usable, the window is UTC days. */
export const suggestionZone = (clock: SuggestionClock | null | undefined, now: number): StatsZone | null => deviceZone(clock?.timeZone, clock?.utcOffsetMinutes, now);
/** What a window records of its clock (shared/insight-overview: `timeZone` null and no offset is UTC days). */
export function windowClock(zone: StatsZone | null, now: number): Pick<SuggestionJob["window"], "timeZone" | "utcOffsetMinutes"> {
  return zone ? { timeZone: zone.name, utcOffsetMinutes: Math.round(zone.offsetAt(now) / 60_000) } : { timeZone: null };
}

/**
 * The actions of earlier completed sets that the user marked done or dismissed by `now`, most recently closed first; one
 * per scope and title. Text is cut to its share of the prompt; `sources` are what each cited, to map onto this prompt's refs.
 */
function closedActions(history: readonly SuggestionJob[], now: number, verified?: ReadonlySet<string>) {
  const closed = history.flatMap(job => job.status === "completed" && job.report ? job.report.actions.flatMap(action => {
    const feedback = job.feedback?.[action.id], at = Date.parse(feedback?.updatedAt ?? "");
    if (!feedback || (feedback.status !== "done" && feedback.status !== "dismissed") || !Number.isFinite(at) || at > now) return [];
    const sources = action.evidence.flatMap(ref => Object.prototype.hasOwnProperty.call(job.evidence ?? {}, ref) ? [job.evidence![ref]] : []);
    // A caller-scoped prompt keeps an earlier action only when every report it cites was checked through the caller.
    if (verified && (!action.evidence.length || !action.evidence.every(ref => Object.prototype.hasOwnProperty.call(job.evidence ?? {}, ref))
      || sources.some(source => !verified.has(source.jobId)))) return [];
    return [{ action, status: feedback.status, at, sources }];
  }) : []).sort((a, b) => b.at - a.at || a.action.title.localeCompare(b.action.title));
  const seen = new Set<string>();
  return closed.filter(item => { const key = `${item.action.scope}\n${item.action.title.trim()}`; if (seen.has(key)) return false; seen.add(key); return true; })
    .slice(0, MAX_EARLIER_ACTIONS).map(({ action, status, at, sources }) => ({ title: safeText(action.title, 160), why: safeText(action.why, 300), scope: action.scope,
      projects: action.projects.slice(0, 6).map(name => safeText(name, 160)), status, at: new Date(at).toISOString(), sources }));
}

/** The reports that take part in a suggestion window's statistics before truncation, newest first. */
export function suggestionWindowReportJobs(jobs: readonly InsightJob[], days: OverviewDays, now: number, clock?: SuggestionClock | null): InsightJob[] {
  const zone = suggestionZone(clock, now);
  const from = zone ? localDayStart(statsLocalDay(now, zone) - (days - 1), zone) : Math.floor(now / DAY) * DAY - (days - 1) * DAY;
  const latest = new Map<string, InsightJob>();
  for (const job of jobs) {
    const at = Date.parse(reportTime(job));
    if (job.status !== "completed" || !job.report || !Number.isFinite(at) || at < from || at > now || job.id.length > 128 || job.agentId.length > 256) continue;
    if (!latest.has(job.id) || stamp(reportTime(latest.get(job.id)!)) < at) latest.set(job.id, job);
  }
  return [...latest.values()].sort((a, b) => stamp(reportTime(b)) - stamp(reportTime(a)) || a.id.localeCompare(b.id));
}

/** Report job ids cited by closed actions of earlier suggestion sets, before dedup or truncation. */
export function suggestionHistoryJobIds(history: readonly SuggestionJob[], now: number): string[] {
  const ids = new Set<string>();
  for (const job of history) {
    if (job.status !== "completed" || !job.report) continue;
    for (const action of job.report.actions) {
      const feedback = job.feedback?.[action.id], at = Date.parse(feedback?.updatedAt ?? "");
      if (!feedback || (feedback.status !== "done" && feedback.status !== "dismissed") || !Number.isFinite(at) || at > now) continue;
      for (const ref of action.evidence) { const source = job.evidence?.[ref]; if (source) ids.add(source.jobId); }
    }
  }
  return [...ids];
}

/**
 * The window is `days` local days of the device's clock, inclusive of today through now (grok-F3): from local midnight
 * `days − 1` days back, each day by its own offset, so a US evening is still today and the start moves with daylight
 * saving. Without any device clock it is UTC calendar days, and the window says so (`timeZone` null, no offset).
 * A report is in it by when it was written (reportTime), not by when its feedback last changed (#66). `history`: the
 * suggestion jobs so far, whose closed actions the prompt lists as `earlier`.
 */
export function collectSuggestionContext(jobs: readonly InsightJob[], days: OverviewDays, now: number, clock?: SuggestionClock | null, history: readonly SuggestionJob[] = [],
  filter?: { reports?: ReadonlySet<string>; history?: ReadonlySet<string> }): SuggestionContext {
  const zone = suggestionZone(clock, now);
  const from = zone ? localDayStart(statsLocalDay(now, zone) - (days - 1), zone) : Math.floor(now / DAY) * DAY - (days - 1) * DAY;
  const newest = suggestionWindowReportJobs(jobs, days, now, clock).filter(job => !filter?.reports || filter.reports.has(job.id));
  const categories = FINDING_CATEGORIES.map(category => ({ category, high: 0, medium: 0, low: 0, open: 0, resolved: 0, falsePositive: 0 }));
  const projects = new Map<string, { name: string; reports: number; openFindings: number; highOpen: number; resolved: number }>();
  for (const job of newest) {
    const project = projects.get(job.projectName) ?? { name: safeText(job.projectName, 240), reports: 0, openFindings: 0, highOpen: 0, resolved: 0 };
    project.reports++;
    for (const finding of job.report!.findings) {
      const category = categories.find(value => value.category === finding.category)!;
      category[finding.severity]++;
      const status = statusOf(job, finding.id);
      if (status === "open") { category.open++; project.openFindings++; if (finding.severity === "high") project.highOpen++; }
      if (status === "resolved") { category.resolved++; project.resolved++; }
      if (status === "false_positive") category.falsePositive++;
    }
    projects.set(job.projectName, project);
  }
  const aggregates: SuggestionContext["aggregates"] = { sourceReports: newest.length, sourceAgents: new Set(newest.map(job => job.agentId)).size, categories,
    projects: [...projects.values()].sort((a, b) => b.openFindings - a.openFindings || b.highOpen - a.highOpen || b.reports - a.reports || a.name.localeCompare(b.name)).slice(0, 12) };
  const priority = (job: InsightJob) => Number(job.report!.findings.some(finding => finding.severity !== "low" && statusOf(job, finding.id) === "open"));
  const candidates = [...newest].sort((a, b) => priority(b) - priority(a) || stamp(reportTime(b)) - stamp(reportTime(a)) || a.id.localeCompare(b.id)).slice(0, MAX_SUGGESTION_REPORTS);
  // The closed actions take their room first, sized with the longest ref each source can get ("R60#…").
  const closed = closedActions(history, now, filter?.history);
  const closedSize = () => serialize(closed.map(({ sources, ...item }) => ({ ...item, evidence: sources.map(source => source.findingId === null ? "R60" : `R60#${source.findingId}`) }))).length;
  while (closed.length && closedSize() > EARLIER_CHARACTERS) closed.pop();
  const budget = DATA_CHARACTERS - (closed.length ? closedSize() + 12 : 0);
  const reports: SuggestionContextReport[] = [];
  let trimmed = false;
  for (const job of candidates) {
    const ref = `R${reports.length + 1}`, report = job.report!;
    trimmed ||= report.strengths.length > 6 || report.nextActions.length > 6;
    let scale = 1;
    const text = (value: string, maximum: number) => { const result = safeText(value, Math.max(20, Math.floor(maximum * scale))); trimmed ||= result !== redactSecrets(value); return result; };
    const makeRow = (): SuggestionContextReport => ({ ref, jobId: job.id, agentId: job.agentId, agentTitle: text(job.agentTitle, 240), projectName: text(job.projectName, 240), model: text(job.runner?.model ?? job.model, 240), at: new Date(stamp(reportTime(job))).toISOString(),
      health: report.health, summary: text(report.summary, 1200),
      findings: report.findings.map(finding => ({ ref: `${ref}#${finding.id}`, id: finding.id, severity: finding.severity, category: finding.category, status: statusOf(job, finding.id),
        title: text(finding.title, 180), detail: text(finding.detail, 700), recommendation: text(finding.recommendation, 500) })),
      strengths: report.strengths.slice(0, 6).map(value => text(value, 350)), nextActions: report.nextActions.slice(0, 6).map(value => text(value, 350)) });
    let row = makeRow();
    // Escape-heavy report text must not consume the entire window and exclude a second valid report.
    while (serialize(row).length > 36000 && scale > 0.02) { scale *= 0.5; row = makeRow(); }
    if (serialize({ aggregates, reports: [...reports, row] }).length > budget) break;
    reports.push(row);
  }
  const refOf = (source: SuggestionEvidence) => {
    const report = reports.find(row => row.jobId === source.jobId);
    return !report ? [] : source.findingId === null ? [report.ref] : report.findings.some(finding => finding.id === source.findingId) ? [`${report.ref}#${source.findingId}`] : [];
  };
  const earlier = closed.map(({ sources, ...item }) => ({ ...item, evidence: [...new Set(sources.flatMap(refOf))] }));
  const references: Record<string, SuggestionEvidence> = {};
  for (const report of reports) {
    const base = { jobId: report.jobId, agentId: report.agentId, agentTitle: report.agentTitle, projectName: report.projectName };
    references[report.ref] = { ...base, findingId: null, title: safeText(report.summary, 180), severity: null, category: null };
    for (const finding of report.findings) references[finding.ref] = { ...base, findingId: finding.id, title: finding.title, severity: finding.severity, category: finding.category };
  }
  const eligible = reports.length >= 2;
  return { window: { days, from: new Date(from).toISOString(), to: new Date(now).toISOString(), reports: reports.length,
    findings: reports.reduce((sum, report) => sum + report.findings.length, 0), agents: new Set(reports.map(report => report.agentId)).size, ...windowClock(zone, now) },
    basis: reports.map(report => report.jobId), parentJob: newest[0] ?? null, reports, earlier, references, aggregates,
    truncated: trimmed || reports.length < newest.length, eligible,
    reason: eligible ? t("serverInsightSuggestions.m001", { value1: reports.length, value2: new Set(reports.map(report => report.agentId)).size }) : t("serverInsightSuggestions.m002", { days: days, value2: reports.length }) };
}

export let SUGGESTION_SYSTEM_PROMPT = t("serverInsightSuggestions.m003", { language: currentLanguage(), languageName: languageName() });
export function buildSuggestionPrompt(context: SuggestionContext, options: { compact?: boolean } = {}): string {
  const instructions = [SUGGESTION_SYSTEM_PROMPT,
    t("serverInsightSuggestions.m004"),
    t("serverInsightSuggestions.m016"),
    t("serverInsightSuggestions.m005", { language: currentLanguage(), languageName: languageName() }),
    t("serverInsightSuggestions.m006"),
    t("serverInsightSuggestions.m007"),
    context.earlier.length ? t("serverInsightSuggestions.m015") : "",
    t("serverInsightSuggestions.m008"),
    t("serverInsightSuggestions.m009"),
    t("serverInsightSuggestions.m010"),
    options.compact ? t("serverInsightSuggestions.m011") : "",
  ].filter(Boolean).join("\n\n");
  const compactText = (value: string, maximum: number) => safeText(value, Math.min(maximum, Math.ceil(value.length * 0.55)));
  const reports = options.compact ? context.reports.map(report => ({ ...report, summary: compactText(report.summary, 500),
    findings: report.findings.map(finding => ({ ...finding, detail: compactText(finding.detail, 260), recommendation: compactText(finding.recommendation, 220) })),
    strengths: report.strengths.map(value => compactText(value, 180)), nextActions: report.nextActions.map(value => compactText(value, 180)) })) : context.reports;
  const earlier = options.compact ? context.earlier.map(item => ({ ...item, why: compactText(item.why, 160) })) : context.earlier;
  const prompt = `${instructions}\n\n<reports_data>${serialize({ window: context.window, aggregates: context.aggregates, truncated: context.truncated || !!options.compact,
    ...(earlier.length ? { earlier } : {}), reports })}</reports_data>`;
  if (prompt.length > MAX_SUGGESTION_PROMPT_CHARACTERS) throw new Error(t("serverInsightSuggestions.m012"));
  return prompt;
}

const replyShape = suggestionReportSchema.shape, themeShape = replyShape.themes.element.shape, actionShape = replyShape.actions.element.shape;
type References = Readonly<Record<string, SuggestionEvidence>>;
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const isPlain = (value: unknown) => value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean";
/** Text built for a field, masked first (masking can lengthen it); the value as written when the field's own schema refuses the text. */
const fitted = (field: ZodType, text: string, written: unknown) => { const masked = redactSecrets(text); return text && field.safeParse(masked).success ? masked : written; };
/** A win or watch item written like a theme ({ title, detail, evidence }): "title: detail". */
function itemText(item: unknown, field: ZodType): unknown {
  if (!isRecord(item)) return item;
  return fitted(field, [item.title, item.detail].flatMap(part => typeof part === "string" && part.trim() ? [part.trim()] : []).join(": "), item);
}
/**
 * An instruction or task: missing is null (the schema's "none"); a flat spec ({ project, goal, steps: […] }) or a list of plain
 * values becomes a "key: value" line per field and a "- item" line per entry, without null or empty fields. A spec with nothing
 * left (`[]`, `{}`, only nulls) is null too, where the field allows it (#53). Anything nested deeper stays as written.
 */
function specText(value: unknown, field: ZodType): unknown {
  if (value === undefined) return null;
  const list = (items: readonly unknown[]) => items.every(isPlain) ? items.flatMap(item => item === null ? [] : [`- ${String(item).trim()}`]) : null;
  let lines: string[] | null = null;
  if (Array.isArray(value)) lines = list(value);
  else if (isRecord(value)) {
    lines = [];
    for (const [key, entry] of Object.entries(value)) {
      const items = Array.isArray(entry) ? list(entry) : null;
      if (isPlain(entry)) { if (entry !== null) lines.push(`${key}: ${String(entry).trim()}`); }
      else if (items) { if (items.length) lines.push(`${key}:`, ...items); }
      else return value;
    }
  }
  if (!lines) return value;
  if (!lines.length) return field.safeParse(null).success ? null : value;
  return fitted(field, lines.join("\n"), value);
}
/** A list field's item cap, read from the schema (the JSON Schema m039 shows the model), so it never drifts from the limit. */
const capOf = (field: ZodType) => (z.toJSONSchema(field) as { maxItems?: number }).maxItems ?? Infinity;
const CAPS = { wins: capOf(replyShape.wins), watch: capOf(replyShape.watch), themeEvidence: capOf(themeShape.evidence), actionEvidence: capOf(actionShape.evidence) };
/** Every item fits the list's item schema: the count is the list's only problem. */
const fits = (list: readonly unknown[], field: z.ZodArray<ZodType>) => list.every(item => field.element.safeParse(item).success);
/** A side note list (wins, watch) longer than its cap, all of whose items fit, keeps its first items up to the cap (#53). */
function capped(list: unknown, field: z.ZodArray<ZodType>, cap: number): unknown {
  return Array.isArray(list) && list.length > cap && fits(list, field) ? list.slice(0, cap) : list;
}
/** The distinct refs, in order, that name a report or a finding of the prompt (the reference check). */
const knownRefs = (refs: readonly string[], references: References) => [...new Set(refs.filter(ref => Object.prototype.hasOwnProperty.call(references, ref)))];
/**
 * Evidence longer than its cap, all of whose items fit: its known refs up to the cap (#53). Repeated and unknown refs are what
 * the reference check drops anyway, so only refs past the cap are lost, never a claim.
 */
function cappedEvidence(list: unknown, field: z.ZodArray<ZodType>, cap: number, references: References): unknown {
  return Array.isArray(list) && list.length > cap && fits(list, field) ? knownRefs(list, references).slice(0, cap) : list;
}
/**
 * A reply put in the schema's shape where the model came close (#39, #53). Paseo's Claude Code, Pi and `extends: "acp"` clients
 * drop the output schema, and without it a model wrote wins and watch items as themes and an action's task as a spec, left the
 * instruction out or wrote it as `[]`, and listed six wins. Only text that fits its field is used; strings written over a limit
 * are not cut, so the reply fails and the retry names the field and the limit (schemaIssues). Of the lists, only wins, watch and
 * evidence give up items over their cap: a sixth win is a side note and a thirteenth ref one more link. Themes and actions are
 * the report itself, steps a procedure whose end matters and projects where a task runs, so those still fail and the retry names
 * the cap. Every other field is validated as written.
 */
function normalizeSuggestionReply(value: unknown, references: References): unknown {
  if (!isRecord(value)) return value;
  const items = (list: unknown, field: z.ZodArray<ZodType>, cap: number) => capped(Array.isArray(list) ? list.map(item => itemText(item, field.element)) : list, field, cap);
  const themes = Array.isArray(value.themes) ? value.themes.map(theme => isRecord(theme)
    ? { ...theme, evidence: cappedEvidence(theme.evidence, themeShape.evidence, CAPS.themeEvidence, references) } : theme) : value.themes;
  const actions = Array.isArray(value.actions) ? value.actions.map(action => isRecord(action)
    ? { ...action, evidence: cappedEvidence(action.evidence, actionShape.evidence, CAPS.actionEvidence, references),
      instruction: specText(action.instruction, actionShape.instruction), task: specText(action.task, actionShape.task) } : action) : value.actions;
  return { ...value, themes, actions, wins: items(value.wins, replyShape.wins, CAPS.wins), watch: items(value.watch, replyShape.watch, CAPS.watch) };
}

export function parseSuggestionText(output: string, references: References): { report: SuggestionReport; evidence: Record<string, SuggestionEvidence>; usage: InsightJob["usage"] } {
  const normalize = (value: unknown) => normalizeSuggestionReply(value, references);
  const { data, usage } = parseInsightOutput(output, value => suggestionReportSchema.safeParse(normalize(value)).success);
  const parsed = suggestionReportSchema.safeParse(redactStrings(normalize(data)));
  if (!parsed.success) throw new InsightReportError(`${t("serverInsightSuggestions.m013")} ${schemaIssues(parsed.error)}`, usage);
  const known = (refs: string[]) => knownRefs(refs, references);
  const report = parsed.data, written = report.actions.length;
  const actionIds = new Set<string>(), themeIds = new Set<string>();
  report.themes = report.themes.flatMap(theme => {
    const evidence = known(theme.evidence);
    if (!evidence.length || themeIds.has(theme.id)) return [];
    themeIds.add(theme.id); return [{ ...theme, evidence }];
  });
  report.actions = report.actions.flatMap(action => {
    const evidence = known(action.evidence);
    if (!evidence.length || actionIds.has(action.id) || !(action.steps.some(step => step.trim()) || action.instruction?.trim() || action.task?.trim())) return [];
    actionIds.add(action.id); return [{ ...action, evidence }];
  });
  // No action is an answer (#66): nothing new to change. Actions that all lacked a real ref or any content are not.
  if (written && !report.actions.length) throw new InsightReportError(t("serverInsightSuggestions.m014"), usage);
  const refs = new Set([...report.themes.flatMap(theme => theme.evidence), ...report.actions.flatMap(action => action.evidence)]);
  return { report, evidence: Object.fromEntries([...refs].map(ref => [ref, { ...references[ref] }])), usage };
}

// Refresh module-level display text when the selected language changes.
onTextChange(() => {
  SUGGESTION_SYSTEM_PROMPT = t("serverInsightSuggestions.m003", { language: currentLanguage(), languageName: languageName() });
});
