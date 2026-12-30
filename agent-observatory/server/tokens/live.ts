import { tokenInput, tokenTotal, WHOLE_TURN_SOURCES, type TokenLive, type TokenLiveAgent } from "../../shared/tokens";
import { statsLocalDay, statsZone, type StatsDirectoryAgent } from "../stats-types";
import { modelCalls, rootSession, sessionKey, type TokenData } from "./data";
import type { TokenDirectory } from "./scope";
import { iso, type LedgerCall } from "./types";

const BUCKET = 10_000;
const bucketOf = (at: number): number => Math.floor(at / BUCKET) * BUCKET;
function text(value: string | null): string | null {
  if (value === null || Buffer.byteLength(value) <= 96) return value;
  let result = "";
  for (const char of value) { if (Buffer.byteLength(result + char) > 93) break; result += char; }
  return result + "…";
}
/** Cumulative rounding conserves integer output across adjacent intervals. */
function portion(call: LedgerCall, left: number, right: number): number {
  if (call.start === null || call.start >= call.at) return call.at >= left && call.at <= right ? call.output : 0;
  const progress = (at: number) => Math.max(0, Math.min(1, (at - call.start!) / (call.at - call.start!)));
  return Math.max(0, Math.round(call.output * progress(right)) - Math.round(call.output * progress(left)));
}
function spread(call: LedgerCall, start: number, output: number[]): void {
  const endIndex = Math.floor((call.at - start) / BUCKET);
  if (call.start === null || call.start >= call.at) { if (endIndex >= 0 && endIndex < output.length) output[endIndex] += call.output; return; }
  const first = Math.max(0, Math.floor((call.start - start) / BUCKET)), last = Math.min(output.length - 1, endIndex);
  for (let index = first; index <= last; index++) output[index] += portion(call, start + index * BUCKET, start + (index + 1) * BUCKET);
}

/**
 * Pure in-memory projection. Directory refresh is deliberately outside this latency-critical path. `today` starts at the
 * device's local midnight (2.14: its IANA zone when known, as on the Token page), counting each UTC hour on the local
 * day it starts in.
 */
export function buildTokenLive(data: TokenData, input: { windowMinutes: 30 | 60; utcOffsetMinutes: number; timeZone?: string | null; detail: "full" | "agents" },
  now: number, directory: Pick<TokenDirectory, "agents">): TokenLive {
  const count = input.windowMinutes * 6, start = bucketOf(now) - (count - 1) * BUCKET, miniStart = bucketOf(now) - 11 * BUCKET;
  const output = input.detail === "full" ? Array<number>(count).fill(0) : [], read = output.map(() => 0), calls = output.map(() => 0);
  // Whole-turn sources' arrival pulses render as a dimmed second series: each step's whole output sits in the bucket
  // it completed in. The axis and the peak stay timed-true; an arrival segment taller than the axis is clipped.
  const arrivalOutput = input.detail === "full" ? Array<number>(count).fill(0) : [];
  const zone = statsZone(input.utcOffsetMinutes, input.timeZone, now), localDay = statsLocalDay(now, zone), today = { total: 0, output: 0, calls: 0 };
  for (const bucket of data.hours.values()) if (bucket.at <= now && statsLocalDay(bucket.at, zone) === localDay) {
    today.total += tokenTotal(bucket); today.output += bucket.output; today.calls += bucket.calls;
  }
  const agents = new Map<string, StatsDirectoryAgent>();
  for (const agent of directory.agents) if (agent.sessionId) {
    const prior = agents.get(agent.sessionId);
    if (!prior || agent.createdAt > prior.createdAt) agents.set(agent.sessionId, agent);
  }
  const rows = new Map<string, TokenLiveAgent>();
  let nowOutput = 0, nowInput = 0, nowCalls = 0;
  for (const call of data.recent.values()) {
    if (call.at > now) continue;
    // A whole-turn record (a Grok turn, a CodeBuddy step, a Gemini response) is logged when it ends with no response
    // time: spread over one 10 s bucket it would read as a burst of thousands of tokens per second, so its output
    // rides in its own dimmed arrival series (never the axis or the peak) while its session's row counts the last ten
    // minutes and shows the token arrival rate — which is what puts a harness without per-call timing on the live
    // card at all.
    const wholeTurn = WHOLE_TURN_SOURCES[call.source];
    if (input.detail === "full") {
      const endIndex = Math.floor((call.at - start) / BUCKET);
      if (wholeTurn) {
        spread(call, start, arrivalOutput);
        if (endIndex >= 0 && endIndex < count) calls[endIndex] += modelCalls(call);
      } else {
        spread(call, start, output);
        if (endIndex >= 0 && endIndex < count) { read[endIndex] += tokenInput(call); calls[endIndex] += modelCalls(call); }
      }
    }
    // The card's now-rate counts arrivals: a whole-turn step's output lands in the trailing minute it completed in.
    if (call.at >= now - 60_000) {
      nowOutput += portion(call, now - 60_000, now); nowInput += tokenInput(call); nowCalls += modelCalls(call);
    }
    if (call.at < now - 600_000) continue;
    // A Codex subagent thread's output shows on its parent session's row.
    const root = rootSession(data, call.source, call.sessionId), key = sessionKey(call.source, root), agent = agents.get(root);
    let row = rows.get(key);
    if (!row) {
      row = { sessionId: root, source: call.source, agentId: agent?.id ?? null, title: text(agent?.title ?? null), model: text(call.model),
        outputPerSec: 0, recent: Array<number>(12).fill(0), output10m: 0, calls10m: 0, lastCallAt: iso(call.at), arrival: wholeTurn || undefined };
      rows.set(key, row);
    }
    row.output10m += call.output; row.calls10m += modelCalls(call);
    // For a whole-turn record `portion` degrades to the arrival rate: the step's whole output lands in the trailing
    // 2 minutes it was completed in, and the 10 s sparkline shows it as one pulse (self-scaled per row).
    row.outputPerSec += portion(call, now - 120_000, now) / 120;
    spread(call, miniStart, row.recent);
    if (iso(call.at) >= row.lastCallAt) { row.lastCallAt = iso(call.at); row.model = text(call.model); }
  }
  let peak: TokenLive["peak"] = null;
  if (input.detail === "full") for (let i = 0; i < output.length; i++) {
    if (output[i] > (peak?.outputPerSec ?? 0) * 10) peak = { outputPerSec: output[i] / 10, at: iso(start + i * BUCKET) };
  }
  const result: TokenLive = { generatedAt: iso(now), bucketMs: BUCKET, start: iso(start), output, arrivalOutput: input.detail === "full" ? arrivalOutput : undefined, input: read, calls,
    now: { outputPerSec: nowOutput / 60, inputPerSec: nowInput / 60, callsPerMin: nowCalls }, peak,
    agents: [...rows.values()].sort((a, b) => b.outputPerSec - a.outputPerSec || b.lastCallAt.localeCompare(a.lastCallAt) || a.sessionId.localeCompare(b.sessionId)).slice(0, 12), today };
  while (result.agents.length && Buffer.byteLength(JSON.stringify(result)) >= 11_900) result.agents.pop();
  return result;
}
