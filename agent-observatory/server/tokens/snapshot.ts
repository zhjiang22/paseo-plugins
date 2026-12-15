import { t } from "../../shared/text";
import { createHash } from "node:crypto";
import { statsRangeDays, vendorOf, type StatsRange } from "../../shared/stats";
import { addTokenCounts, emptyTokenCounts, MAX_TOKEN_ROOTS, TOKEN_SOURCES, TOKEN_UNMATCHED, tokenSourceNames, tokenTotal, type TokenCounts, type TokenProviderModel, type TokenProviderRow, type TokenRow, type TokenSession, type TokenSnapshot, type TokenSource } from "../../shared/tokens";
import type { StatsDirectory } from "../stats-directory";
import { statsDayText, statsLocalDay, statsLocalHour, statsZone, type StatsDirectoryAgent } from "../stats-types";
import { binSpeed, projectName, rootSession, sessionKey, type CallRecord, type TokenData } from "./data";
import { isTemporaryDirectory } from "./roots";
import { DAY, dayOf, HOUR, iso } from "./types";

/** Byte limits also keep multibyte titles within the relay payload budget. IDs remain usable for navigation. */
function text(value: string, bytes = 96): string {
  if (Buffer.byteLength(value) <= bytes) return value;
  let result = "";
  for (const char of value) { if (Buffer.byteLength(result + char) > bytes - 3) break; result += char; }
  return result + "…";
}
const nullableText = (value: string | null): string | null => value === null ? null : text(value);
function wireKey(value: string): string {
  return Buffer.byteLength(value) <= 160 ? value : `${text(value, 135)}:${createHash("sha256").update(value).digest("hex").slice(0, 20)}`;
}
interface ProviderModel extends TokenCounts { key: string; label: string; vendor: string | null; cost: number; lastAt: number }
interface Breakdown extends TokenCounts { key: string; label: string; vendor: string | null; ids: Set<string>; lastAt: number; models?: Map<string, ProviderModel> }
interface Session extends TokenCounts { sessionId: string; source: TokenSession["source"]; cwd: string; firstAt: number; lastAt: number; subagentCalls: number; models: Map<string | null, number> }
/** A bucket's reported cost, if a parser ever supplies one; this ledger's sources carry none, so it stays 0. */
function bucketCost(bucket: unknown): number {
  const value = (bucket as { cost?: unknown }).cost;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}
function getRow(rows: Map<string, Breakdown>, key: string, label: string, vendor: string | null): Breakdown {
  let row = rows.get(key);
  if (!row) { row = { key, label, vendor, ids: new Set(), lastAt: -Infinity, ...emptyTokenCounts() }; rows.set(key, row); }
  return row;
}
function sortedRows(rows: Map<string, Breakdown>): Breakdown[] {
  return [...rows.values()].sort((a, b) => tokenTotal(b) - tokenTotal(a) || a.key.localeCompare(b.key));
}
/** Project row of sessions run in a system temporary directory (2.14: Grok CLI runs headless in fresh ones by the hundred). */
export const TOKEN_TEMPORARY_PROJECT = "__temporary__";
function projectFor(cwd: string, projects: Map<string, StatsDirectoryAgent>): { key: string; label: string } {
  const agent = projects.get(cwd);
  if (!agent && isTemporaryDirectory(cwd)) return { key: TOKEN_TEMPORARY_PROJECT, label: t("serverTokensSnapshot.m001") };
  return { key: agent?.projectKey || cwd || "unknown", label: agent?.projectName || projectName(cwd) };
}
function projectRows(rows: Breakdown[], limit: number): TokenRow[] {
  const selected = rows.length <= limit ? rows : rows.slice(0, limit - 1);
  if (rows.length > limit) {
    const other: Breakdown = { key: "__other__", label: t("serverTokensSnapshot.m002"), vendor: null, ids: new Set(), lastAt: -Infinity, ...emptyTokenCounts() };
    for (const row of rows.slice(limit - 1)) {
      addTokenCounts(other, row); for (const id of row.ids) other.ids.add(id); other.lastAt = Math.max(other.lastAt, row.lastAt);
    }
    selected.push(other);
  }
  return selected.map(row => ({ ...emptyTokenCounts(), ...Object.fromEntries(Object.keys(emptyTokenCounts()).map(key => [key, row[key as keyof TokenCounts]])),
    key: wireKey(row.key), label: text(row.label), vendor: row.vendor, sessions: row.ids.size, lastAt: Number.isFinite(row.lastAt) ? iso(row.lastAt) : null }));
}
/** A provider's models ranked by total tokens (cost breaks ties, matching the 模型用量 panel); past `limit` the rest merge into one 其他 row. */
function projectProviderModels(models: Map<string, ProviderModel> | undefined, limit: number): TokenProviderModel[] {
  const ranked = models ? [...models.values()].sort((a, b) => tokenTotal(b) - tokenTotal(a) || b.cost - a.cost || a.key.localeCompare(b.key)) : [];
  const selected = ranked.slice(0, Math.max(0, limit));
  if (ranked.length > limit) {
    const other: ProviderModel = { key: "__other__", label: t("serverTokensSnapshot.m002"), vendor: null, cost: 0, lastAt: -Infinity, ...emptyTokenCounts() };
    for (const row of ranked.slice(Math.max(0, limit))) { addTokenCounts(other, row); other.cost += row.cost; other.lastAt = Math.max(other.lastAt, row.lastAt); }
    selected.push(other);
  }
  return selected.map(row => ({ key: wireKey(row.key), label: text(row.label), vendor: row.vendor,
    calls: row.calls, input: row.input, cacheWrite: row.cacheWrite, cacheRead: row.cacheRead, output: row.output,
    cost: row.cost, lastAt: Number.isFinite(row.lastAt) ? iso(row.lastAt) : null }));
}
/** Provider rows: the existing token-row projection plus its one-level model breakdown. Dropped providers merge their models too, so sums stay whole. */
function projectProviderRows(rows: Breakdown[], limit: number, modelLimit: number): TokenProviderRow[] {
  const selected = rows.length <= limit ? rows : rows.slice(0, Math.max(0, limit - 1));
  if (rows.length > limit) {
    const models = new Map<string, ProviderModel>();
    const other: Breakdown = { key: "__other__", label: t("serverTokensSnapshot.m002"), vendor: null, ids: new Set(), lastAt: -Infinity, models, ...emptyTokenCounts() };
    for (const row of rows.slice(Math.max(0, limit - 1))) {
      addTokenCounts(other, row); for (const id of row.ids) other.ids.add(id); other.lastAt = Math.max(other.lastAt, row.lastAt);
      for (const model of row.models?.values() ?? []) {
        const target = models.get(model.key) ?? { key: model.key, label: model.label, vendor: model.vendor, cost: 0, lastAt: -Infinity, ...emptyTokenCounts() };
        addTokenCounts(target, model); target.cost += model.cost; target.lastAt = Math.max(target.lastAt, model.lastAt); models.set(model.key, target);
      }
    }
    selected.push(other);
  }
  return selected.map(row => ({ ...projectRows([row], 1)[0]!, models: projectProviderModels(row.models, modelLimit) }));
}
function percentile(speeds: Map<number, number>, quantile: number): number | null {
  let total = 0; for (const n of speeds.values()) total += n;
  if (!total) return null;
  const target = Math.ceil(total * quantile); let count = 0;
  for (const [bin, n] of [...speeds].sort((a, b) => a[0] - b[0])) { count += n; if (count >= target) return binSpeed(bin); }
  return null;
}

/**
 * Projection only: all log reads, retention and directory refresh happen outside an RPC build. Days and hours are the
 * device's (2.14): `timeZone` when this server knows it and it agrees with the offset now (server/stats-types), each
 * UTC hour bucket converted with the offset of its own instant, so a range across a daylight-saving change stays exact;
 * else the fixed `utcOffsetMinutes`. `owners` names the provider of sessions that match no agent but were read from a
 * root that belongs to one custom provider (session key → provider id).
 */
export function buildTokenSnapshot(data: TokenData, input: { range: StatsRange; utcOffsetMinutes: number; timeZone?: string | null }, now: number,
  directory: StatsDirectory, coverage: TokenSnapshot["coverage"], owners: ReadonlyMap<string, string> = new Map()): TokenSnapshot {
  const zone = statsZone(input.utcOffsetMinutes, input.timeZone, now), length = statsRangeDays[input.range];
  // Day numbers (days since 1970-01-01 in the device's calendar), not instants: local midnights move with the offset.
  const localDay = (at: number) => statsLocalDay(at, zone), today = localDay(now);
  const from = today - (length - 1), previousFrom = from - length, oldest = dayOf(now) - 399 * DAY;
  const totals = emptyTokenCounts(), previous = emptyTokenCounts(), allTime = emptyTokenCounts();
  const daily = Array.from({ length }, (_, index) => ({ day: statsDayText(from + index), ...emptyTokenCounts() }));
  const hours = Array<number>(24).fill(0), models = new Map<string, Breakdown>(), sources = new Map<string, Breakdown>(), projects = new Map<string, Breakdown>();
  const agents = new Map<string, StatsDirectoryAgent>(), cwdAgents = new Map<string, StatsDirectoryAgent>();
  for (const agent of [...directory.agents].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id))) {
    if (agent.sessionId && !agents.has(agent.sessionId)) agents.set(agent.sessionId, agent);
    if (agent.cwd && !cwdAgents.has(agent.cwd)) cwdAgents.set(agent.cwd, agent);
  }
  const inRange = (at: number): boolean => { if (at > now) return false; const day = localDay(at); return day >= from && day <= today; };
  for (const map of [data.hours, data.days]) for (const bucket of map.values()) {
    if (bucket.at > now || bucket.at < oldest) continue;
    addTokenCounts(allTime, bucket);
    // An hour counts on the local day it starts in. A UTC day bucket (older than 91 days) counts on the local day of its
    // midday, the one most of its hours fall on in any zone.
    const at = map === data.days ? bucket.at + 12 * HOUR : bucket.at, day = localDay(at);
    if (day >= previousFrom && day < from) addTokenCounts(previous, bucket);
    if (day < from || day > today) continue;
    addTokenCounts(totals, bucket); addTokenCounts(daily[day - from], bucket);
    hours[statsLocalHour(at, zone)] += tokenTotal(bucket);
    const model = getRow(models, bucket.model ?? "unknown", bucket.model ?? t("serverTokensSnapshot.m003"), vendorOf(bucket.model, null));
    const source = getRow(sources, bucket.source, tokenSourceNames[bucket.source], null);
    for (const row of [model, source]) { addTokenCounts(row, bucket); row.lastAt = Math.max(row.lastAt, bucket.lastAt); }
  }
  for (const bucket of data.projectHours.values()) {
    if (!inRange(bucket.at)) continue;
    const project = projectFor(bucket.cwd, cwdAgents), row = getRow(projects, project.key, project.label, null);
    addTokenCounts(row, bucket); row.lastAt = Math.max(row.lastAt, bucket.lastAt);
  }
  const sessions = new Map<string, Session>(), providers = new Map<string, Breakdown>();
  const fallbackRows = new Set<string>(), attributedRows = new Set<string>();
  for (const bucket of data.sessionHours.values()) {
    if (!inRange(bucket.at)) continue;
    // A Codex subagent thread is part of its parent session: all of its calls are subagent calls (2.13).
    const root = rootSession(data, bucket.source, bucket.sessionId), child = root !== bucket.sessionId;
    const id = sessionKey(bucket.source, root), project = projectFor(bucket.cwd, cwdAgents), agent = agents.get(root);
    models.get(bucket.model ?? "unknown")?.ids.add(id); sources.get(bucket.source)?.ids.add(id); projects.get(project.key)?.ids.add(id);
    // No agent: the provider whose own log directory the session came from, if one does (gemini-B9). Otherwise the
    // session's own source — a terminal run of a configured harness burns that harness's quota, so it lands in the
    // harness's row (omp, claude, …); only a bucket without a source at all stays unmatched.
    const claimed = owners.get(id) ?? owners.get(sessionKey(bucket.source, bucket.sessionId));
    const owner = agent?.provider ?? claimed ?? bucket.source ?? null;
    if (owner !== null && (agent?.provider || claimed !== undefined)) attributedRows.add(owner);
    else if (owner !== null) fallbackRows.add(owner);
    const provider = getRow(providers, owner ?? TOKEN_UNMATCHED, owner ?? t("serverTokensSnapshot.m004"), null);
    addTokenCounts(provider, bucket); provider.lastAt = Math.max(provider.lastAt, bucket.lastAt); provider.ids.add(id);
    if (owner) {
      const mix = provider.models ?? (provider.models = new Map<string, ProviderModel>()), key = bucket.model ?? "unknown";
      let model = mix.get(key);
      if (!model) { model = { key, label: bucket.model ?? t("serverTokensSnapshot.m003"), vendor: vendorOf(bucket.model, null), cost: 0, lastAt: -Infinity, ...emptyTokenCounts() }; mix.set(key, model); }
      addTokenCounts(model, bucket); model.cost += bucketCost(bucket); model.lastAt = Math.max(model.lastAt, bucket.lastAt);
    }
    let row = sessions.get(id);
    if (!row) { row = { sessionId: root, source: bucket.source, cwd: bucket.cwd, firstAt: bucket.firstAt, lastAt: bucket.lastAt,
      subagentCalls: 0, models: new Map(), ...emptyTokenCounts() }; sessions.set(id, row); }
    addTokenCounts(row, bucket); row.firstAt = Math.min(row.firstAt, bucket.firstAt);
    if (bucket.lastAt >= row.lastAt) { row.cwd = bucket.cwd; row.lastAt = bucket.lastAt; }
    row.subagentCalls += child ? bucket.calls : bucket.subagentCalls; row.models.set(bucket.model, (row.models.get(bucket.model) ?? 0) + bucket.calls);
  }
  // Per-session detail is kept for 5,000 sessions; anything the session rows miss (never in practice) stays unmatched, so rows add up to the totals.
  const matched = emptyTokenCounts(); for (const row of providers.values()) addTokenCounts(matched, row);
  const rest = Object.fromEntries(Object.keys(matched).map(key => [key, Math.max(0, totals[key as keyof TokenCounts] - matched[key as keyof TokenCounts])])) as TokenCounts;
  if (rest.calls || tokenTotal(rest)) addTokenCounts(getRow(providers, TOKEN_UNMATCHED, t("serverTokensSnapshot.m005"), null), rest);
  // The row's vendor follows the model it calls most, as before; the models carry their own vendor for their own dots.
  for (const row of providers.values()) {
    const top = row.models ? [...row.models.values()].sort((a, b) => b.calls - a.calls || a.key.localeCompare(b.key))[0] : undefined;
    if (top) row.vendor = vendorOf(top.key === "unknown" ? null : top.key, row.key);
  }
  // A row only ever fed by the source fallback is the harness itself: label it with the harness's own name
  // (CodeBuddy, not the bare source id codebuddy). A row any agent attributed to keeps the provider's id.
  for (const key of fallbackRows) if (!attributedRows.has(key)) {
    const row = providers.get(key), name = tokenSourceNames[key as TokenSource];
    if (row && name) row.label = name;
  }
  const unmatched = providers.get(TOKEN_UNMATCHED), providerRanked = sortedRows(new Map([...providers].filter(([key]) => key !== TOKEN_UNMATCHED)));
  // Without the agent directory every session would look unmatched; the row is left out until it has been read.
  const providerRows = (limit: number, modelLimit: number): TokenProviderRow[] | undefined => directory.loaded ? [...projectProviderRows(providerRanked, limit, modelLimit), ...(unmatched ? projectProviderRows([unmatched], 1, modelLimit) : [])] : undefined;
  let paseoTokens = 0;
  for (const row of sessions.values()) if (agents.has(row.sessionId)) paseoTokens += tokenTotal(row);
  const sessionRows: TokenSession[] = [...sessions.values()].sort((a, b) => tokenTotal(b) - tokenTotal(a) || a.sessionId.localeCompare(b.sessionId)).slice(0, 20).map(row => {
    const agent = agents.get(row.sessionId), model = [...row.models].sort((a, b) => b[1] - a[1] || (a[0] ?? "").localeCompare(b[0] ?? ""))[0]?.[0] ?? null;
    return { ...addTokenCounts(emptyTokenCounts(), row), sessionId: row.sessionId.slice(0, 256), source: row.source, model: nullableText(model),
      project: text(projectFor(row.cwd || data.sessions.get(sessionKey(row.source, row.sessionId))?.cwd || "", cwdAgents).label),
      agentId: agent?.id.slice(0, 256) ?? null, title: nullableText(agent?.title ?? null), firstAt: iso(row.firstAt), lastAt: iso(row.lastAt), subagentCalls: row.subagentCalls };
  });
  let fastest: CallRecord | null = null, biggest: CallRecord | null = null;
  const speeds = new Map<number, number>();
  for (const row of data.recordHours.values()) {
    if (!inRange(row.at)) continue;
    for (const [bin, n] of Object.entries(row.speeds)) speeds.set(Number(bin), (speeds.get(Number(bin)) ?? 0) + n);
    for (const item of row.fastest) if (item.at <= now && (!fastest || item.tps > fastest.tps || item.tps === fastest.tps && item.at < fastest.at)) fastest = item;
    for (const item of row.biggest) if (item.at <= now && (!biggest || item.output > biggest.output || item.output === biggest.output && item.at < biggest.at)) biggest = item;
  }
  const peakDay = daily.reduce<TokenSnapshot["records"]["peakDay"]>((peak, row) => tokenTotal(row) > (peak?.total ?? 0) ? { day: row.day, total: tokenTotal(row) } : peak, null);
  const modelRows = sortedRows(models), projectBreakdown = sortedRows(projects);
  const roots = coverage.roots.slice(0, MAX_TOKEN_ROOTS);
  // More harnesses add diagnostic roots, not more RPC payload allowance. Share the path-text budget across roots;
  // retain every source, file count and error, without reducing the actual directories the ingester watches.
  const rootPathBytes = Math.min(512, Math.floor(8192 / Math.max(1, roots.length)));
  const result: TokenSnapshot = { generatedAt: iso(now), range: input.range, utcOffsetMinutes: input.utcOffsetMinutes, timeZone: zone.name,
    from: statsDayText(from), to: statsDayText(today), totals, previous, allTime, daily, hours,
    models: projectRows(modelRows, 24), sources: projectRows(sortedRows(sources), TOKEN_SOURCES.length), projects: projectRows(projectBreakdown, 24), sessions: sessionRows,
    records: { peakDay, fastest: fastest ? { tps: fastest.tps, model: nullableText(fastest.model), at: iso(fastest.at), output: fastest.output } : null,
      biggest: biggest ? { output: biggest.output, model: nullableText(biggest.model), at: iso(biggest.at) } : null },
    speed: { p50: percentile(speeds, 0.5), p90: percentile(speeds, 0.9) }, paseoShare: tokenTotal(totals) ? Math.min(1, paseoTokens / tokenTotal(totals)) : null,
    coverage: { ...coverage, backfill: { ...coverage.backfill }, roots: roots.map(root => ({ source: root.source, path: text(root.path, rootPathBytes), files: root.files, error: root.error === null ? null : text(root.error, 160) })) } };
  const providerList = providerRows(24, 8); if (providerList) result.providers = providerList;
  // Large valid identifiers cannot be shortened without breaking navigation. Reduce low-ranked rows only if needed;
  // the provider strategy runs first, then the global models, then the nested per-provider models.
  let modelLimit = 24, projectLimit = 24, providerLimit = 24, providerModelsLimit = 8;
  while (Buffer.byteLength(JSON.stringify(result)) >= 59_000) {
    if (result.sessions.length > 5) result.sessions.pop();
    else if ((result.providers?.length ?? 0) > 4 && providerLimit >= Math.max(modelLimit, projectLimit)) result.providers = providerRows(--providerLimit, providerModelsLimit);
    else if (result.models.length > 2 && modelLimit >= projectLimit) result.models = projectRows(modelRows, --modelLimit);
    else if (result.projects.length > 2) result.projects = projectRows(projectBreakdown, --projectLimit);
    else if (result.models.length > 2) result.models = projectRows(modelRows, --modelLimit);
    else if ((result.providers?.length ?? 0) > 0 && providerModelsLimit > 0) result.providers = providerRows(providerLimit, --providerModelsLimit);
    else break;
  }
  return result;
}
