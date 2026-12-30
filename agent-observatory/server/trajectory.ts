import { createHash } from "node:crypto";
import { t } from "../shared/text";
import type { PaseoApi } from "./paseo-types";
import type { SessionTrajectory, TrajectoryRow, WebPage, WebRow } from "../shared/trajectory";
import { normalizeTimelinePage, object, projectTimelineRows, string, type TimelineCursor, type TimelineRow } from "../shared/timeline";
import { excerptParts, excerptText } from "../shared/evidence";
import { isCredentialField, redactSecrets } from "./insight-analysis";
import { isWebLink } from "./web-evidence";

export interface TrajectoryOptions {
  limit?: number; maxCharacters?: number; signal?: AbortSignal; after?: TimelineCursor;
  reflect?: boolean | { reviewedThrough: number; capturedAt: string; required: ReadonlySet<string>; fingerprinted: ReadonlySet<string> };
}
/** Stop logical work immediately even when a host RPC cannot cancel its wire read. */
export function abortable<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  return new Promise<T>((resolve, reject) => {
    const canceled = () => { cleanup(); reject(Object.assign(new Error(t("serverTrajectory.m001")), { name: "AbortError" })); };
    const cleanup = () => signal.removeEventListener("abort", canceled);
    pending.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
    if (signal.aborted) canceled(); else signal.addEventListener("abort", canceled, { once: true });
  });
}
const textOrNull = (value: unknown): string | null => string(value) || null;
function dateOrNull(value: unknown): string | null {
  const text = string(value); return text && Number.isFinite(Date.parse(text)) ? text : null;
}
/** How much of a web search's hits an excerpt keeps: a usual search returns 9 or 10, with titles and URLs well under these lengths. */
const WEB_RESULTS = { count: 10, title: 200, url: 300 };
const FETCH_URL = 400;
const normalized = (text: string) => text.replace(/\r\n?/g, "\n").normalize("NFC");
/** Identifies a message by its masked text. Two texts that differ only where an excerpt was cut must not look alike. */
const textFingerprint = (row: Pick<TimelineRow, "turnId" | "item">, text: string) => createHash("sha256").update(JSON.stringify([row.turnId, row.item.type, normalized(text)])).digest("hex");
/** A row's reference without its end: a call that was still running keeps its start and gets a later end. */
export const referenceStart = (ref: string) => ref.slice(0, ref.lastIndexOf("-"));
/** Text from the web on one line, masked whole before it is cut, so that it cannot start an evidence line of its own. */
function webLine(value: unknown, limit: number): { text: string; cut: boolean } {
  const line = redactSecrets(string(value)).replace(/[\s\p{Cc}]+/gu, " ").trim(), cut = line.length > limit;
  return { text: cut ? `${line.slice(0, limit - 1)}…` : line, cut };
}
/**
 * Summarize tool intent/result, not entire embedded source files and SDK payloads. Everything is masked before it is cut: each
 * string whole (redactSecrets), every string under a credential field name whole whatever it looks like (`AWS_SESSION_TOKEN`,
 * `password`), and the JSON of a structured value once more. A cut could part a value from its key, prefix or header, and JSON
 * escaping hides a value from the patterns.
 *
 * With `pageOf`, which numbers a URL as Paseo recorded it, a search with hits and a page fetch also say what they hold of the web
 * (#73). The text is the same either way, and the URL itself goes nowhere else.
 */
export function summarizeTrajectoryRow(row: TimelineRow, pageOf?: (url: string) => number, reflect = false): { text: string; truncated: boolean; web?: WebRow; hasOutput?: true; summaryHash?: string } {
  const item = row.item;
  if ((!reflect || item.type !== "tool_call") && typeof item.text === "string") {
    const text = redactSecrets(item.text), excerpt = excerptText(text, item.type === "reasoning" ? 1500 : 6000);
    // An instruction is compared as a whole, before this cut and the shorter ones of the request and the report.
    return reflect && item.type === "user_message" ? { ...excerpt, summaryHash: textFingerprint(row, text) } : excerpt;
  }
  if ((!reflect || item.type !== "tool_call") && typeof item.message === "string") return excerptText(redactSecrets(item.message), 6000);
  // Attachment metadata, errors and other raw payloads cannot stand in for missing user instructions.
  if (reflect && item.type !== "tool_call") return { text: "", truncated: true };
  let truncated = false;
  const compact = (value: unknown, depth = 0, secret = false): unknown => {
    if (typeof value === "string") { const excerpt = excerptText(secret && value ? "[redacted]" : redactSecrets(value), 700); truncated ||= excerpt.truncated; return excerpt.text; }
    if (depth > 3) { truncated = true; return t("serverTrajectory.m002"); }
    if (Array.isArray(value)) { truncated ||= value.length > 8; return value.slice(0, 8).map(entry => compact(entry, depth + 1, secret)); }
    if (value && typeof value === "object") {
      const entries = Object.entries(value).filter(([key]) => !reflect || !/^(?:env(?:ironment|vars)?|headers|(?:workspace)?metadata|raw(?:log|response)?|cwd)$/i.test(key));
      truncated ||= entries.length > 15;
      return Object.fromEntries(entries.slice(0, 15).map(([key, entry]) => [key, compact(entry, depth + 1, secret || isCredentialField(key))]));
    }
    return value;
  };
  // Hash only the masked fields we summarize. A localized excerpt or a smaller report budget
  // must not change the identity of a citation, or conceal a changed result in the middle.
  const { offset, limit: length } = object(item.detail), folder = reflect ? reviewOperation(item)?.folder : undefined;
  const digest = reflect ? createHash("sha256").update(JSON.stringify([row.turnId, item.type, folder && redactSecrets(folder), offset, length])) : undefined;
  const lines: string[] = [];
  const add = (label: string, value: unknown, limit = 1200) => {
    if (value === undefined || value === null || value === "") return;
    const raw = redactSecrets(typeof value === "string" ? value : JSON.stringify(compact(value)) ?? "");
    digest?.update(JSON.stringify([label, normalized(raw)]));
    const excerpt = excerptText(raw, limit); truncated ||= excerpt.truncated;
    lines.push(`${label}: ${excerpt.text}`);
  };
  let web: WebRow | undefined, hasOutput = false;
  if (item.type === "tool_call") {
    const detail = object(item.detail);
    // `shown`: the URL as the row's text has it. Only one that is still the recorded URL can be opened.
    const webPage = (url: string, title: string, shown: string): WebPage[] => pageOf && url.trim() ? [{ page: pageOf(url), title, url: shown, link: shown === url && isWebLink(url) }] : [];
    add("tool", item.name, 180); add("status", item.status, 30); add("kind", detail.type, 40);
    add("command", detail.command, 1400); if (!reflect) add("cwd", detail.cwd, 300); add("file", detail.filePath, 400);
    add("query", detail.query, 600); add("url", detail.url, FETCH_URL); add("task", detail.description, 600);
    add("exitCode", detail.exitCode, 40);
    add("error", item.error, 1200);
    const input = detail.input ?? item.input ?? item.arguments;
    if (input !== undefined && !detail.command) add("input", input, 1200);
    const found = detail.output ?? detail.result ?? (reflect ? undefined : detail.log) ?? detail.content ?? detail.text, output = typeof found === "string" ? redactSecrets(found) : found;
    const room = item.status === "failed" || item.error ? 2800 : 2000;
    add("output", output, room);
    hasOutput = reflect && item.status === "running" && typeof output === "string" && !!output.trim();
    // OpenCode's webfetch reaches the timeline without a detail type of its own.
    const opened = string(detail.type === "fetch" ? detail.url : /^web_?fetch$/i.test(string(item.name)) ? object(input).url : "");
    const fetched = webPage(opened, "", webLine(opened, FETCH_URL).text);
    if (fetched.length) web = { query: null, pages: fetched, text: typeof output === "string" ? excerptParts(redactSecrets(output), room) : [] };
    if (typeof output === "string" && output.length > 2000) {
      const signals: string[] = [];
      for (const match of output.matchAll(/^.*(?:error|failed|exception|traceback|assertion|permission denied|timed?\s*out|exit code|失败|错误|拒绝|失敗|錯誤|拒絕).*$/gmi)) { // i18n-ignore: Match original Chinese provider/user text; this is parser data.
        signals.push(match[0].slice(0, 220)); if (signals.length >= 5) break;
      }
      add("errorSignals", signals.join("\n"), 1100);
    }
    // The pages a web search returned, one line each.
    const oneLine = (value: unknown, limit: number) => { const { text, cut } = webLine(value, limit); truncated ||= cut; return text; };
    // A page counts once, where it first appears, by the exact URL Paseo recorded: masked or cut, two pages can look alike.
    const seen = new Set<unknown>();
    const hits = (Array.isArray(detail.webResults) ? detail.webResults : []).map(object).filter(hit => string(hit.title) || string(hit.url))
      .filter(({ url }) => !string(url).trim() || !seen.has(url) && seen.add(url));
    truncated ||= hits.length > WEB_RESULTS.count;
    // Paseo repeats the URL as the title of a page that has none.
    const pages = hits.slice(0, WEB_RESULTS.count).flatMap(hit => {
      const title = hit.title === hit.url ? "" : oneLine(hit.title, WEB_RESULTS.title), url = oneLine(hit.url, WEB_RESULTS.url);
      add("webResult", [title, url].filter(Boolean).join(" | "));
      return webPage(string(hit.url), title, url);
    });
    if (pages.length) web = { query: webLine(detail.query, 300).text, pages, text: [] };
    add("diff", detail.unifiedDiff, 800);
    if (detail.oldString !== undefined || detail.newString !== undefined) add("edit", { old: detail.oldString, next: detail.newString }, 800);
    if (!lines.length && !reflect) add("data", item, 3000);
  } else add(item.type, item.type === "todo" ? item.items : item.data ?? item, 5000);
  const summary = excerptText(lines.join("\n"), 6000);
  return { text: summary.text, truncated: truncated || summary.truncated, ...(web ? { web } : {}), ...(hasOutput ? { hasOutput: true } : {}),
    ...(digest ? { summaryHash: digest.digest("hex") } : {}) };
}
function reviewOperation(item: TimelineRow["item"]): TrajectoryRow["operation"] {
  if (item.type !== "tool_call") return;
  const detail = object(item.detail), command = string(detail.command), file = string(detail.filePath);
  const request = [command, file, detail.url, detail.query, detail.input ?? item.input ?? item.arguments, detail.oldString, detail.newString];
  if (!request.some(value => typeof value === "string" ? value.trim() : value)) return;
  // A host may be remote. Compare exact absolute paths without resolving them against the plugin's cwd.
  const cwd = string(detail.cwd);
  const absolute = (path: string) => /^(?:\/|[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/.test(path) && !path.includes("\0");
  const needsCwd = !!command || !!file && !absolute(file);
  return { kind: string(detail.type), target: command || file, folder: !needsCwd ? "" : absolute(cwd) ? cwd : null,
    call: createHash("sha256").update(JSON.stringify([item.name, ...request, detail.offset, detail.limit])).digest("hex"),
    ...(typeof detail.exitCode === "number" ? { exitCode: detail.exitCode } : {}) };
}

function mergePageRows(existing: TimelineRow[], incoming: TimelineRow[]): TimelineRow[] {
  const byKey = new Map(existing.map(row => [row.key, row]));
  for (const row of incoming) {
    const previous = byKey.get(row.key);
    if (!previous) byKey.set(row.key, row);
    else if (row.item.type === "tool_call") byKey.set(row.key, projectTimelineRows([previous, row])[0]);
    else if (row.seqEnd > previous.seqEnd) byKey.set(row.key, row);
  }
  return projectTimelineRows([...byKey.values()].sort((a, b) => a.seqStart - b.seqStart || a.seqEnd - b.seqEnd));
}
/** Read-only, bounded source acquisition shared by evidence and model analysis. */
export async function fetchTrajectory(paseo: PaseoApi, agentId: string, options: TrajectoryOptions = {}): Promise<SessionTrajectory> {
  if (options.signal?.aborted) throw Object.assign(new Error(t("serverTrajectory.m003")), { name: "AbortError" });
  const recheck = typeof options.reflect === "object" ? options.reflect : undefined;
  const limit = Math.max(1, Math.min(1500, Math.floor(options.limit ?? 1500)));
  const maxCharacters = Math.max(1000, Math.min(400000, Math.floor(options.maxCharacters ?? 400000)));
  const handle = paseo.agents.ref(agentId);
  const initial = await abortable(handle.refresh(), options.signal);
  if (!initial?.agent) throw new Error(t("serverTrajectory.m004"));
  let source = object(initial.agent);
  if (options.reflect && (((recheck || source.id) && source.id !== agentId) || object(source.labels)["observatory.role"] === "insight")) throw new Error(t("reflect.unsafe"));
  let rows: TimelineRow[] = [];
  let epoch = "";
  let cursor: TimelineCursor | undefined = options.after;
  let direction: "after" | "before" = options.after ? "after" : "before";
  let hasOlder = false, hasNewer = false, gap = false, truncated = false;
  let pages = 0, resetCount = 0;
  let coveredEndSeq: number | undefined;
  const reasons: string[] = [];
  const visited = new Set<string>();
  const reference = (row: TimelineRow) => `${agentId}:${row.epoch}:${row.seqStart}-${row.seqEnd}`;
  // A recheck compares fingerprints: only a saved row without one needs its whole text. New rows are counted, not compared.
  const relevant = (row: TimelineRow) => !recheck || recheck.required.has(reference(row)) && !recheck.fingerprinted.has(reference(row));
  // Pages are told apart by the exact URL Paseo recorded, masked or cut in the text or not. The URLs end with this read.
  const urls = new Map<string, number>(), pageOf = (url: string) => urls.get(url) ?? (urls.set(url, urls.size + 1), urls.size);
  for (;;) {
    let payload: unknown;
    try {
      if (options.signal?.aborted) throw Object.assign(new Error(t("serverTrajectory.m005")), { name: "AbortError" });
      payload = await abortable(handle.timeline.refetch({ direction: cursor ? direction : "tail",
        ...(cursor ? { cursor } : {}), projection: "projected", limit: Math.min(150, limit) }), options.signal);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      if (!rows.length) throw error;
      reasons.push(t("serverTrajectory.m006", { value1: error instanceof Error ? error.message : t("serverTrajectory.m007") }));
      truncated = true; hasOlder = true; break;
    }
    const page = normalizeTimelinePage(payload);
    pages++;
    // An agent message is not a user goal, but new input from another agent can invalidate the diagnosis.
    if (recheck && (page.endCursor?.epoch !== page.epoch || page.startCursor?.epoch !== page.epoch
      || page.rows.some(row => row.seqEnd > page.endCursor!.seq ||
        (row.seqEnd > recheck.reviewedThrough && row.item.type === "user_message" && row.item.agentMessage)))) gap = true;
    if (direction === "after" && (page.reset || options.after?.epoch !== page.epoch)) { direction = "before"; rows = []; visited.clear(); cursor = undefined; }
    if (epoch && page.epoch !== epoch) {
      rows = []; visited.clear(); resetCount++;
      if (resetCount > 1) { reasons.push(t("serverTrajectory.m008")); truncated = true; break; }
    }
    epoch = page.epoch;
    // Once the recent window is full, walk only as far as the nearest human instruction, still within 20 pages.
    const seekingGoal = options.reflect && rows.length >= limit;
    const compactRows = projectTimelineRows(page.rows).filter(({ item }) => !options.reflect
      || (item.type === "user_message" ? !item.agentMessage : !seekingGoal && ["assistant_message", "tool_call", "error"].includes(item.type))).map(row => {
      const item = row.item;
      const summary = summarizeTrajectoryRow(row, options.reflect ? undefined : pageOf, !!options.reflect);
      truncated ||= relevant(row) && summary.truncated;
      // Keep only bounded evidence while walking older pages, not megabytes of
      // nested source-code strings inside each original tool payload.
      return { ...row, item: { type: item.type, text: summary.text, ...(summary.web ? { web: summary.web } : {}),
        ...(summary.hasOutput ? { hasOutput: true } : {}),
        ...(summary.summaryHash ? { summaryHash: summary.summaryHash } : {}),
        ...(recheck && item.type === "tool_call" ? { operation: reviewOperation(item) } : {}),
        ...(options.reflect && item.type === "user_message" ? { truncated: summary.truncated } : {}),
        ...(item.name !== undefined ? { name: options.reflect ? redactSecrets(string(item.name)).slice(0, 180) : item.name } : {}),
        ...(item.callId !== undefined ? { callId: item.callId } : {}),
        ...(item.status !== undefined ? { status: item.status } : {}),
        ...(item.messageId !== undefined ? { messageId: item.messageId } : {}) } };
    });
    rows = mergePageRows(rows, compactRows);
    hasOlder = page.hasOlder;
    // Older pages naturally report hasNewer. The first tail establishes coverage
    // of the current end; later before pages do not imply a missing newer range.
    if (pages === 1 || page.reset || direction === "after") { hasNewer = page.hasNewer; coveredEndSeq = page.endCursor?.seq ?? coveredEndSeq; }
    gap ||= page.gap || !!options.reflect && (page.reset || resetCount > 0);
    truncated ||= page.truncated || !!seekingGoal;
    if (rows.length >= limit) {
      const goal = options.reflect ? rows.findLast(row => row.item.type === "user_message") : undefined;
      if (rows.length > limit) {
        if (recheck) gap = true;
        rows = rows.slice(-limit);
        if (goal && limit > 1 && !rows.includes(goal)) rows[0] = goal;
        hasOlder = true;
      }
      if (hasOlder) reasons.push(t("serverTrajectory.m009"));
      if (!options.reflect || goal || !page.hasOlder || direction === "after") break;
    }
    // Rechecks start at the live tail. Stop once every saved instruction and citation is in view.
    if (recheck) {
      const inView = new Set(rows.map(row => referenceStart(reference(row))));
      if ([...recheck.required].every(ref => inView.has(referenceStart(ref)))) break;
    }
    const nextCursor = direction === "after" ? page.endCursor : page.startCursor;
    if (!(direction === "after" ? hasNewer : hasOlder) || !nextCursor || !page.rows.length) break;
    const nextKey = `${nextCursor.epoch}:${nextCursor.seq}`;
    const stalled = cursor && cursor.epoch === nextCursor.epoch && (direction === "after" ? nextCursor.seq <= cursor.seq : nextCursor.seq >= cursor.seq);
    if (visited.has(nextKey) || stalled && !page.reset) {
      reasons.push(t("serverTrajectory.m010")); truncated = true; break;
    }
    visited.add(nextKey); cursor = nextCursor;
    if (pages >= 20) { reasons.push(t("serverTrajectory.m011")); truncated = true; break; }
  }
  // Read across the available turns before allocating a fair content budget.
  // A huge recent shell script must not crowd earlier user instructions out.
  const instructions = [];
  if (options.reflect) {
    // Never treat inter-agent messages as instructions. Include the opening constraints only if we have the beginning.
    const users = rows.filter(row => row.item.type === "user_message");
    for (const row of new Set([...(!hasOlder && users.length ? [users[0]] : []), ...users.slice(-2)])) {
      const cut = excerptText(string(row.item.text).trim(), 3000);
      instructions.push({ ref: reference(row), text: cut.text, truncated: !!row.item.truncated || cut.truncated, summaryHash: string(row.item.summaryHash) });
    }
  }
  const evidence: TrajectoryRow[] = [];
  let characters = 0;
  const summaries = rows.map(row => summarizeTrajectoryRow(row));
  const weights = rows.map(row => row.item.type === "user_message" || row.item.type === "error" || row.item.status === "failed" ? 3 : row.item.type === "reasoning" ? 0.6 : 1.5);
  const weightTotal = weights.reduce((sum, weight) => sum + weight, 0) || 1;
  const quotas = summaries.map((summary, index) => Math.min(summary.text.length, Math.floor(maxCharacters * weights[index] / weightTotal)));
  let spare = maxCharacters - quotas.reduce((sum, value) => sum + value, 0);
  const priority = rows.map((_, index) => index).sort((a, b) => weights[b] - weights[a] || b - a);
  for (const index of priority) { const extra = Math.min(spare, summaries[index].text.length - quotas[index]); quotas[index] += extra; spare -= extra; }
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index], summary = summaries[index], excerpt = excerptText(summary.text, quotas[index]);
    const text = excerpt.text;
    truncated ||= relevant(row) && (summary.truncated || excerpt.truncated);
    characters += text.length;
    evidence.push({ ref: reference(row), epoch: row.epoch,
      seqStart: row.seqStart, seqEnd: row.seqEnd, at: dateOrNull(row.timestamp), turnId: row.turnId ?? null,
      kind: row.item.type, text, toolName: row.item.type === "tool_call" ? textOrNull(row.item.name) : null,
      toolStatus: row.item.type === "tool_call" ? textOrNull(row.item.status) : null,
      ...(options.reflect ? { summaryHash: string(row.item.summaryHash) || textFingerprint(row, string(row.item.text)) } : {}),
      ...(row.item.hasOutput ? { hasOutput: true } : {}),
      ...(row.item.operation ? { operation: row.item.operation as TrajectoryRow["operation"] } : {}),
      ...(row.item.web ? { web: row.item.web as WebRow } : {}) });
  }
  if (gap) reasons.push(t("serverTrajectory.m012"));
  if (hasOlder && !reasons.length) reasons.push(t("serverTrajectory.m013"));
  if (truncated && !reasons.length) reasons.push(t("serverTrajectory.m014"));
  // Recheck the live state after the bounded read: the turn could have ended while paging through evidence.
  if (recheck) {
    const latest = await abortable(handle.refresh(), options.signal);
    if (!latest?.agent || latest.agent.id !== agentId || latest.agent.labels?.["observatory.role"] === "insight") throw new Error(t("reflect.unsafe"));
    const promptAt = dateOrNull(latest.agent.lastUserMessageAt);
    if (latest.agent.lastUserMessageAt !== source.lastUserMessageAt
      || (promptAt && Date.parse(promptAt) > Date.parse(recheck.capturedAt) && recheck.required.has(instructions.at(-1)?.ref ?? ""))) gap = true;
    source = object(latest.agent);
  } else source = object(handle.current?.() ?? initial.agent);
  const placement = object(initial.project), checkout = object(placement.checkout);
  const projectId = string(placement.projectKey);
  const attentionAt = dateOrNull(source.attentionTimestamp);
  const latestPromptAt = dateOrNull(source.lastUserMessageAt);
  const currentCompletion = source.attentionReason === "finished" && source.status !== "running" && !source.activeTurn
    && (!attentionAt || !latestPromptAt || Date.parse(attentionAt) >= Date.parse(latestPromptAt));
  return {
    agent: { id: agentId, title: string(source.title) || agentId, provider: string(source.provider), model: textOrNull(source.model),
      cwd: textOrNull(source.cwd), workspaceId: textOrNull(source.workspaceId), archivedAt: dateOrNull(source.archivedAt),
      status: string(source.status), attentionReason: textOrNull(source.attentionReason) },
    project: projectId ? { id: projectId, name: string(placement.projectName) || projectId,
      rootPath: textOrNull(checkout.mainRepoRoot) || textOrNull(checkout.repoRoot) || textOrNull(checkout.rootPath)
        || textOrNull(checkout.worktreeRoot) || textOrNull(checkout.cwd) } : null,
    capturedAt: new Date().toISOString(), rows: evidence,
    ...(options.reflect ? { reflection: { instructions, state: {
      status: textOrNull(source.status), activeTurnId: textOrNull(object(source.activeTurn).turnId),
      waitingOn: typeof source.waitingOn === "number" && Number.isSafeInteger(source.waitingOn) && source.waitingOn >= 0 ? source.waitingOn : null,
      pendingPermissions: Array.isArray(source.pendingPermissions) ? source.pendingPermissions.length : null,
    } } } : {}),
    coverage: { complete: !hasOlder && !hasNewer && !gap && !truncated, hasOlder, hasNewer, gap, truncated,
      reason: reasons.length ? [...new Set(reasons)].join(t("serverTrajectory.m015")) : null, projectedItems: evidence.length, characters, pages,
      firstAt: evidence.find(row => row.at)?.at ?? null, lastAt: [...evidence].reverse().find(row => row.at)?.at ?? null, epoch, endSeq: coveredEndSeq },
    counts: { userTurns: evidence.filter(row => row.kind === "user_message").length,
      assistantMessages: evidence.filter(row => row.kind === "assistant_message").length,
      tools: evidence.filter(row => row.kind === "tool_call").length,
      toolFailures: evidence.filter(row => row.kind === "tool_call" && row.toolStatus === "failed").length,
      errors: evidence.filter(row => row.kind === "error").length,
      observedTurnIds: new Set(evidence.map(row => row.turnId).filter(Boolean)).size },
    completionEvidence: { kind: currentCompletion ? "attention_finished" : "none", at: currentCompletion ? attentionAt : null },
  };
}
