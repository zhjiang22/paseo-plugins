import { t } from "../shared/text";
import { createHash, randomUUID } from "node:crypto";
import { open, readFile, readdir, rename, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { insightJobSchema, insightJobSummarySchema, insightSettingsSchema, insightSourceSchema, type InsightJob, type InsightJobSummary, type InsightSettings } from "../shared/insights";
import { excerptText } from "../shared/evidence";
import { feedbackOn } from "../shared/finding-ids";
import { ensurePrivateDirectory } from "./paseo-home";

export const MAX_SUCCESSFUL_REPORTS = 60;
/** Reflections have a limit of their own, so that they never push out an ordinary report or status. Everything together stays under the 140 of the list and the index. */
export const MAX_REFLECTIONS = 8;
const MAX_REFLECTION_STATUSES = 2;
export const MAX_REPORT_BYTES = 768 * 1024;
export const MAX_REPORT_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_INDEX_BYTES = 8 * 1024 * 1024;
/** How many cooldowns the index keeps, and how many turn counters besides those that a job needs. */
export const MAX_INDEXED_AGENTS = 2000;
const active = new Set(["queued", "collecting", "analyzing"]);
export const cooldownSchema = z.object({ fingerprint: z.string(), analyzedAt: z.string(), reportId: z.string(), source: insightSourceSchema.optional() });
/** `counterId`: given when a baseline is first read from the counter. It tells the counter from one that began again at 0 (#100). */
export const activitySchema = z.object({ turns: z.number().int().nonnegative(), generation: z.number().int().nonnegative(), latestTurnAt: z.string().nullable(), counterId: z.string().optional() });
export type InsightCooldown = z.infer<typeof cooldownSchema>;
export type InsightActivity = z.infer<typeof activitySchema>;
export interface InsightStoredState { settings: InsightSettings; jobs: InsightJob[]; cooldowns: Record<string, InsightCooldown>; activity: Record<string, InsightActivity>; revision: number }
const settingsFileSchema = z.object({ version: z.union([z.literal(1), z.literal(2)]), settings: insightSettingsSchema });
const indexSchema = z.object({ version: z.literal(2), revision: z.number().int().nonnegative(), jobs: z.array(insightJobSummarySchema).max(140),
  cooldowns: z.record(z.string(), cooldownSchema), activity: z.record(z.string(), activitySchema) });
const reportSchema = z.object({ version: z.literal(1), job: insightJobSchema });
const filename = (id: string) => `${createHash("sha256").update(id).digest("hex")}.json`;
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

export function summarizeInsight(job: InsightJob): InsightJobSummary {
  const { report, evidence: _evidence, ...summary } = job;
  return { ...summary, reportAvailable: !!report, summary: report?.summary.slice(0, 300) ?? null, health: report?.health ?? null,
    findings: report?.findings.length ?? 0, resolvedFindings: report?.findings.filter(finding => feedbackOn(job, finding.id)?.status === "resolved").length ?? 0 };
}
export function fitInsightReport(job: InsightJob): InsightJob {
  if (bytes({ version: 1, job }) <= MAX_REPORT_BYTES) return job;
  const bounded = structuredClone(job);
  // Claims only present the evidence (#73): they give way before any of it does.
  for (const finding of bounded.report?.findings ?? []) delete finding.web;
  if (bytes({ version: 1, job: bounded }) <= MAX_REPORT_BYTES) return bounded;
  bounded.agentTitle = bounded.agentTitle.slice(0, 240); bounded.projectName = bounded.projectName.slice(0, 240);
  bounded.stage = bounded.stage.slice(0, 1500); bounded.error = bounded.error?.slice(0, 2000) ?? null;
  for (let limit = 1200; bytes({ version: 1, job: bounded }) > MAX_REPORT_BYTES && limit >= 100; limit = Math.floor(limit / 2)) {
    bounded.evidence = bounded.evidence?.map(row => ({ ...row, text: excerptText(row.text, limit).text }));
  }
  while (bytes({ version: 1, job: bounded }) > MAX_REPORT_BYTES && bounded.evidence?.length) bounded.evidence.pop();
  if (bounded.report) bounded.report.limitations = [...bounded.report.limitations.slice(0, 7), t("serverInsightStorage.m001")];
  if (bytes({ version: 1, job: bounded }) > MAX_REPORT_BYTES) throw new Error(t("serverInsightStorage.m002"));
  return bounded;
}
/** Status noise has its own budget and can never evict a successful report. */
export function retainInsightJobs(jobs: InsightJob[]): InsightJob[] {
  let reports = 0, statuses = 0, totalBytes = 0, reflections = 0, reflectionStatuses = 0;
  const skips = new Set<string>();
  return [...jobs].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).filter(job => {
    if (active.has(job.status)) return true;
    if (job.reviewer) return job.status === "completed" && job.report ? reflections++ < MAX_REFLECTIONS : reflectionStatuses++ < MAX_REFLECTION_STATUSES;
    if (job.status === "completed" && job.report) {
      const size = bytes({ version: 1, job });
      if (reports >= MAX_SUCCESSFUL_REPORTS || totalBytes + size > MAX_REPORT_TOTAL_BYTES) return false;
      reports++; totalBytes += size; return true;
    }
    if (job.status === "skipped") { if (skips.has(job.agentId)) return false; skips.add(job.agentId); }
    return statuses++ < 60;
  });
}
/** The counter with an id, so that a baseline can be read from it; one at 0 for an agent nothing was recorded for. */
export function identifiedCounter(counter: InsightActivity | undefined): InsightActivity & { counterId: string } {
  return { turns: 0, generation: 0, latestTurnAt: null, ...counter, counterId: counter?.counterId ?? randomUUID() };
}
/**
 * Whether a baseline can have been read from this counter, which has no id. `complete`: none of the counters was dropped or lost.
 * Before counters had ids, an agent nothing was recorded for had none, and its report a baseline of 0.
 */
function gaveBaseline(counter: InsightActivity | undefined, source: NonNullable<InsightJob["source"]>, complete: boolean): boolean {
  if (!counter) return complete && !source.observedTurnCounter && !source.observedGeneration;
  if (counter.turns < source.observedTurnCounter || counter.generation < (source.observedGeneration ?? 0)) return false;
  // Level with the baseline although a turn began after it: the counter began again. One that is ahead gives no such sign.
  return counter.turns > source.observedTurnCounter ? complete : !(Date.parse(counter.latestTurnAt ?? "") > Date.parse(source.capturedAt));
}
/** Gives every agent with a baseline a counter with an id, where the file had none: an older version wrote it, or the counters were lost. */
function identifyCounters(jobs: InsightJob[], activity: Record<string, InsightActivity>, complete: boolean) {
  for (const agentId of new Set(jobs.filter(job => job.source && !activity[job.agentId]?.counterId).map(job => job.agentId))) {
    const counter = activity[agentId], identified = activity[agentId] = identifiedCounter(counter);
    for (const { source } of jobs.filter(job => job.agentId === agentId)) if (source) {
      if (gaveBaseline(counter, source, complete)) source.observedCounterId = identified.counterId; else delete source.observedCounterId;
    }
  }
}
export class InsightStorage {
  /** What the last start could not read. It stays until the next start. */
  private notice: string | null = null;
  /** What the last write could not save. The next write of the same kind that succeeds clears it. */
  private settingsError: string | null = null;
  private dataError: string | null = null;
  private writes: Promise<unknown> = Promise.resolve();
  private readonly saved = new Map<string, string>();
  private savedIndex: string | null = null;
  private savedSettings: string | null = null;
  private readonly reports: string;
  constructor(private readonly directory: string) { this.reports = join(directory, "insight-reports"); }
  get error(): string | null { return this.dataError ?? this.settingsError ?? this.notice; }
  private async read(path: string, maximum: number): Promise<unknown | undefined> {
    try { if ((await stat(path)).size > maximum) throw new Error("file too large"); return JSON.parse(await readFile(path, "utf8")); }
    catch (error) { if ((error as { code?: string }).code === "ENOENT") return undefined; throw error; }
  }
  private async atomic(path: string, data: unknown) {
    await ensurePrivateDirectory(this.directory);
    const temp = `${path}.${randomUUID()}.tmp`;
    try { const handle = await open(temp, "wx", 0o600); try { await handle.writeFile(JSON.stringify(data)); await handle.sync(); } finally { await handle.close(); } await rename(temp, path); }
    finally { await unlink(temp).catch(() => {}); }
  }
  private async backup(path: string) { await rename(path, `${path}.backup`).catch(() => {}); }
  private async recoverReports(): Promise<InsightJob[]> {
    const recovered: InsightJob[] = [];
    let files: string[];
    try { files = await readdir(this.reports); } catch { return recovered; }
    for (const name of files.filter(name => /^[a-f0-9]{64}\.json$/.test(name)).slice(0, 120)) {
      try { const value = reportSchema.parse(await this.read(join(this.reports, name), MAX_REPORT_BYTES)); if (filename(value.job.id) === name) recovered.push(value.job); }
      catch { await rename(join(this.reports, name), join(this.directory, "insight-report.corrupt.backup")).catch(() => {}); }
    }
    return retainInsightJobs(recovered);
  }
  async load(defaults: InsightSettings): Promise<InsightStoredState> {
    let settings = structuredClone(defaults), settingsKnown = false, settingsBroken = false, settingsMigrated = false;
    const config = join(this.directory, "insight-settings.json"), index = join(this.directory, "insight-index.json"), legacy = join(this.directory, "insights.json");
    try { const raw = await this.read(config, 65536); if (raw !== undefined) {
      const saved = settingsFileSchema.parse(raw); settings = saved.settings; settingsKnown = true;
      if (saved.version === 1) { settings = { ...settings, autoEnabled: false, runner: { kind: "grok" } }; settingsMigrated = true; }
      else this.savedSettings = JSON.stringify(settings);
    } }
    catch { settingsBroken = true; settings.autoEnabled = false; this.notice = t("serverInsightStorage.m003"); await this.backup(config); }
    const result: InsightStoredState = { settings, jobs: [], cooldowns: {}, activity: {}, revision: 1 };
    let imported = false, countersComplete = false;
    try {
      const raw = await this.read(index, MAX_INDEX_BYTES);
      if (raw !== undefined) {
        const saved = indexSchema.parse(raw); result.cooldowns = saved.cooldowns; result.activity = saved.activity; result.revision = saved.revision;
        countersComplete = Object.keys(saved.activity).length < MAX_INDEXED_AGENTS;
        if (!settingsKnown && !settingsBroken) { result.settings.autoEnabled = false; this.notice = t("serverInsightStorage.m004"); }
        for (const summary of saved.jobs) {
          let job: InsightJob = insightJobSchema.parse({ ...summary, report: null });
          if (summary.reportAvailable) try {
            const stored = reportSchema.parse(await this.read(join(this.reports, filename(summary.id)), MAX_REPORT_BYTES));
            if (stored.job.id !== summary.id) throw new Error("report ID mismatch"); job = stored.job;
          } catch { await rename(join(this.reports, filename(summary.id)), join(this.directory, "insight-report.corrupt.backup")).catch(() => {}); job = { ...job, status: "failed", stage: t("serverInsightStorage.m005"), error: t("serverInsightStorage.m006") }; this.notice = t("serverInsightStorage.m007"); }
          result.jobs.push(job);
        }
      } else {
        // Legacy legal maxima can exceed 8 MB. Recover settings independently
        // and validate each report, rather than dropping the whole history.
        const old = await this.read(legacy, 128 * 1024 * 1024);
        if (old !== undefined) {
          imported = true; const saved = old as Record<string, unknown>;
          if (!settingsKnown && !settingsBroken) { const parsed = insightSettingsSchema.safeParse(saved.settings); result.settings = { ...(parsed.success ? parsed.data : defaults), autoEnabled: false, runner: { kind: "grok" } }; }
          if (Array.isArray(saved.jobs)) for (const value of saved.jobs) {
            const parsed = insightJobSchema.safeParse(value); if (!parsed.success) { this.notice = t("serverInsightStorage.m008"); continue; }
            try { result.jobs.push(fitInsightReport(parsed.data)); } catch { this.notice = t("serverInsightStorage.m009"); }
          }
          const fingerprints = saved.fingerprints && typeof saved.fingerprints === "object" ? saved.fingerprints as Record<string, unknown> : {};
          for (const job of [...result.jobs].sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt))) if (!job.reviewer && job.status === "completed") result.cooldowns[job.agentId] = {
            fingerprint: typeof fingerprints[job.id] === "string" ? fingerprints[job.id] as string : "", analyzedAt: job.updatedAt, reportId: job.id, source: job.source };
        } else result.jobs = await this.recoverReports();
      }
    } catch {
      if (!settingsKnown) result.settings.autoEnabled = false;
      this.notice = t("serverInsightStorage.m010");
      await this.backup(index); await this.backup(legacy);
      result.jobs = await this.recoverReports();
    }
    // A reflection is never the baseline of an automatic review, even when rebuilding an index from disk.
    for (const job of result.jobs) if (job.reviewer && result.cooldowns[job.agentId]?.reportId === job.id) delete result.cooldowns[job.agentId];
    for (const job of [...result.jobs].reverse()) if (!job.reviewer && job.status === "completed" && !result.cooldowns[job.agentId]) result.cooldowns[job.agentId] = {
      fingerprint: "", analyzedAt: job.source?.capturedAt ?? job.updatedAt, reportId: job.id, source: job.source };
    result.jobs = retainInsightJobs(result.jobs);
    identifyCounters(result.jobs, result.activity, countersComplete);
    if (!settingsKnown || settingsBroken || settingsMigrated) await this.saveSettings(result.settings);
    if (imported && await this.save(result)) await this.backup(legacy);
    return result;
  }
  async saveSettings(settings: InsightSettings) {
    const snapshot = structuredClone(settings), signature = JSON.stringify(snapshot);
    this.writes = this.writes.then(async () => {
      try {
        if (this.savedSettings !== signature) { await this.atomic(join(this.directory, "insight-settings.json"), { version: 2, settings: snapshot }); this.savedSettings = signature; }
        this.settingsError = null;
      } catch { this.settingsError = t("serverInsightStorage.m011"); }
    });
    await this.writes;
  }
  /** Resolves with whether this very state is on disk. It never rejects, and neither an earlier nor a later save changes its answer. */
  save(state: InsightStoredState): Promise<boolean> {
    const snapshot = { ...state, jobs: [...state.jobs], cooldowns: { ...state.cooldowns }, activity: { ...state.activity } };
    const write = this.writes.then(async () => {
      try {
        await ensurePrivateDirectory(this.directory); await ensurePrivateDirectory(this.reports);
        for (const job of snapshot.jobs) if (job.report) {
          const signature = createHash("sha256").update(JSON.stringify(job)).digest("base64");
          if (this.saved.get(job.id) === signature) continue;
          await this.atomic(join(this.reports, filename(job.id)), { version: 1, job: fitInsightReport(job) }); this.saved.set(job.id, signature);
        }
        const index = { jobs: snapshot.jobs.map(summarizeInsight), cooldowns: snapshot.cooldowns, activity: snapshot.activity };
        // Revision-only bumps are not worth a 170 KB rewrite and fsync; content changes always are.
        const digest = createHash("sha256").update(JSON.stringify(index)).digest("base64");
        if (digest !== this.savedIndex) { await this.atomic(join(this.directory, "insight-index.json"), { version: 2, revision: snapshot.revision, ...index }); this.savedIndex = digest; }
        this.dataError = null;
      } catch { this.dataError = t("serverInsightStorage.m012"); return false; }
      // Everything is saved by now: files of dropped reports that cannot be removed wait for the next save.
      const retained = new Set(snapshot.jobs.filter(job => job.report).map(job => filename(job.id)));
      for (const name of await readdir(this.reports).catch(() => [])) if (/^[a-f0-9]{64}\.json$/.test(name) && !retained.has(name)) await unlink(join(this.reports, name)).catch(() => {});
      return true;
    });
    this.writes = write;
    return write;
  }
  async close() { await this.writes; }
}
