import * as zlib from "node:zlib";
import { basename, dirname } from "node:path";
import type { CallSink, Candidate, LedgerCall, LogFile, ParserState } from "./types";
import { callKey, count, object, text, validStart, type ObjectValue } from "./values";

/**
 * DeepSeek Harness (dsh) session logs (issue #25): the token record every published dsh keeps — the npm CLI
 * `@deepseek-ai/dsh` under any profile, and DeepSeek Harness Desktop. The cost ledger the dsh source also reads
 * (`storages/cost-meter/ledger.json`, see parser.ts) comes from a build that was never published; no npm package writes it.
 *
 * Layout (`@deepseek-ai/dsh-session-persistence-jsonl`, root `$DSH_HOME/sessions` in `@deepseek-ai/dsh-base`, shared by every
 * profile): `--<cwd>--/<session id>/` holds one file per Session format generation, `session.vN.jsonl.zstd` (checksummed
 * Zstandard frames, one per durable append) or, when a profile sets `compression: none`, `session.vN.jsonl` (plain lines). dsh
 * has written format 4 from 0.1.7 (September 2026) to 0.2.3 (November 2026). It migrates an older session into a new v4 file
 * when it next opens it, and a later format will land in a file of its own, so only `session.v4.*` is read: a format this
 * reader does not know is never misread. The first record is the header (`type: "session"`: id, createdAt, cwd, parentSession,
 * isSeeded, origin); every other record is one event `{ type, seq, time, data }`.
 *
 * Counted the way dsh's own token meter totals a session (`tokenUsage`, `@deepseek-ai/dsh-token-meter`): each
 * `assistant/message` and `assistant/attempt` reports its call's usage (`data.usage`, else the last usage chunk of its stream),
 * and a later report for the same turn and step replaces the earlier one until `llm/retry-started` begins another attempt,
 * which counts again. A `compaction/summary` adds the summarizing call's own usage, which the meter leaves out. `TokenUsage`
 * is disjoint: `inputTokens` is uncached input, cache reads and writes are reported apart, and `reasoningTokens` is part of
 * `outputTokens`. A forked session (`isSeeded`) begins with a copy of its source's events, up to a tagged `session/end-seed`
 * marker and all older than the fork itself: those belong to the source and are skipped. The model is the route
 * `provider:model`, as in the ledger; the project is the header's cwd; a subagent's session (`origin: "subagent"`) is linked to
 * the session that created it, which its calls count for. Only counters, the route, times, ids and the cwd are kept.
 */
export const DSH_LOG_NAMES: readonly string[] = ["session.v4.jsonl.zstd", "session.v4.jsonl"];
export const isDshLogName = (name: string): boolean => DSH_LOG_NAMES.includes(name);
/** dsh's cost ledger, read whole by parseDshLedger. */
export const isDshLedger = (file: Pick<LogFile, "source" | "path">): boolean => file.source === "dsh" && basename(file.path) === "ledger.json";

/**
 * The session a log belongs to, from its directory's name: dsh writes every UTF-16 unit outside `[A-Za-z0-9._-]` (and `~`
 * itself) as `~XXXX` (`encodeSegment`). The header's id confirms it once read.
 */
export function dshSessionId(path: string): string {
  return basename(dirname(path)).replace(/~([0-9A-Fa-f]{4})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/** The events the fold reads; anything else (prompts, tool output, …) is never parsed. */
const RELEVANT = /"type":"(?:session|step\/start|request\/header|request\/context|llm\/retry-started|session\/end-seed|assistant\/message|assistant\/attempt|compaction\/summary)"/;
const stamp = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
/** A route as the ledger names it: `provider:model` (the model alone without a provider). */
function route(provider: unknown, model: unknown): string | null {
  const id = text(model, 240), via = text(provider, 240);
  return id ? (via ? `${via}:${id}` : id).slice(0, 240) : null;
}
function remember(list: string[], id: string): void { if (id && !list.includes(id) && list.length < 256) list.push(id); }

function readHeader(row: ObjectValue, state: ParserState): void {
  state.metaSeen = true;
  const id = text(row.id, 256), createdAt = stamp(row.createdAt);
  const ok = row.version === 4 && !!id && createdAt !== null && typeof row.isSeeded === "boolean";
  state.dshLog = { ok, createdAt: createdAt ?? 0, seeded: row.isSeeded === true, cut: false, subagent: row.origin === "subagent", slot: null };
  if (!ok) return;
  state.sessionId = id; state.legacySessionId = id; remember(state.sessions, id);
  state.cwd = text(row.cwd, 4096);
  const parent = text(row.parentSession, 256);
  state.threadId = id; state.parentThread = row.origin === "subagent" && parent && parent !== id ? parent : null;
  if (state.parentThread) remember(state.links, state.parentThread);
}

/** The usage one settlement reports: its own, else its stream's last usage chunk (dsh-token-meter `usageOf`). */
function settlementUsage(data: ObjectValue, message: boolean): ObjectValue | null {
  if (message && data.usage !== undefined) return object(data.usage);
  const stream = Array.isArray(data.stream) ? data.stream : [];
  for (let index = stream.length - 1; index >= 0; index--) {
    const record = object(stream[index]), chunk = object(record.chunk);
    if (record.type === "chunk" && chunk.type === "usage") return object(chunk.usage);
  }
  return null;
}

function emitUsage(file: LogFile, sink: CallSink, key: unknown[], model: string | null, at: number, start: number | null, usage: ObjectValue): void {
  const input = count(usage.inputTokens), cacheRead = count(usage.cacheReadTokens), cacheWrite = count(usage.cacheWriteTokens), output = count(usage.outputTokens);
  // A report of nothing (an attempt that failed before any token) is not a call.
  if (!input && !cacheRead && !cacheWrite && !output) return;
  const state = file.state;
  const call: LedgerCall = { key: callKey(key), source: "dsh", sessionId: state.sessionId, cwd: state.cwd, model, at, start, input, cacheWrite, cacheRead, output,
    reasoning: Math.min(output, count(usage.reasoningTokens)), subagent: state.dshLog?.subagent ?? false };
  const candidate: Candidate = { call, forked: false };
  // The same key is the same attempt reported again: it replaces the earlier report (the ingester corrects the counts).
  const previous = state.open?.call.key === call.key ? state.open : null, settled = previous ? null : state.open;
  state.open = candidate;
  sink(candidate, previous, file, settled);
}

/** One record of a dsh session log; see the module comment. */
export function parseDshLogLine(line: string, file: LogFile, sink: CallSink): void {
  if (!RELEVANT.test(line)) return;
  let row: ObjectValue;
  try { row = object(JSON.parse(line)); } catch { return; }
  const state = file.state;
  if (row.type === "session") { if (!state.dshLog) readHeader(row, state); return; }
  const log = state.dshLog;
  if (!log?.ok) return;
  const data = object(row.data), at = stamp(row.time);
  // A usage report counts when it has a time and is the session's own: what a fork copied from its source precedes the fork's
  // tagged marker and the fork itself.
  const counted = at !== null && !(log.seeded && (!log.cut || at < log.createdAt));
  switch (row.type) {
    case "step/start":
      log.slot = { turn: count(data.turn), step: count(data.step), retry: 0 }; state.inputAt = at; return;
    case "request/header": {
      const config = object(object(data.header).config);
      state.model = route(config.provider, config.model) ?? state.model;
      if (at !== null) state.inputAt = at;
      return;
    }
    case "request/context": state.model = route(data.provider, data.model) ?? state.model; return;
    case "llm/retry-started": {
      const turn = count(data.turn), step = count(data.step), slot = log.slot;
      log.slot = { turn, step, retry: slot && slot.turn === turn && slot.step === step ? slot.retry + 1 : 1 };
      state.inputAt = at;
      return;
    }
    case "session/end-seed": if (data.inherited === true) log.cut = true; return;
    case "compaction/summary": {
      const usage = data.usage === undefined ? null : object(data.usage);
      if (!usage || !counted) return;
      emitUsage(file, sink, ["dsh", state.sessionId, "compaction", text(data.compactionId, 256) || String(count(row.seq))], route(data.provider, data.model) ?? state.model, at!, null, usage);
      return;
    }
    case "assistant/message": case "assistant/attempt": {
      const turn = count(data.turn), step = count(data.step), message = row.type === "assistant/message";
      if (!log.slot || log.slot.turn !== turn || log.slot.step !== step) log.slot = { turn, step, retry: 0 };
      const source = object(object(data.message).source);
      if (message) state.model = route(source.provider, source.model) ?? state.model;
      const usage = settlementUsage(data, message);
      if (!usage || !counted) return;
      // The request starts when its step, header or retry does (response time, as for the other sources).
      emitUsage(file, sink, ["dsh", state.sessionId, turn, step, log.slot.retry], state.model, at!, validStart(state.inputAt, at!), usage);
      return;
    }
  }
}

/** Node's synchronous Zstandard decoder (Node 22.15+ / 23.8+); null on an older runtime. Replaceable in tests. */
type ZstdDecode = (buffer: Buffer, options?: { maxOutputLength?: number }) => Buffer;
const nodeZstd = (zlib as unknown as { zstdDecompressSync?: unknown }).zstdDecompressSync;
export const dshZstd: { decode: ZstdDecode | null } = { decode: typeof nodeZstd === "function" ? nodeZstd as ZstdDecode : null };

const ZSTD_MAGIC = 0xFD2FB528;
/**
 * Where the Zstandard frame at `start` ends (RFC 8878), from its header and block headers alone: null when the bytes end
 * inside it (a torn tail, or an append still being written), undefined when they are not a frame. A skippable frame is
 * stepped over whole. Decoding stops after one frame, so a log of many is decoded one frame at a time.
 */
export function zstdFrameEnd(buffer: Buffer, start: number): number | null | undefined {
  if (buffer.length - start < 4) return null;
  const magic = buffer.readUInt32LE(start);
  if (magic >>> 4 === 0x184D2A5) {
    if (buffer.length - start < 8) return null;
    const end = start + 8 + buffer.readUInt32LE(start + 4);
    return end <= buffer.length ? end : null;
  }
  if (magic !== ZSTD_MAGIC) return undefined;
  if (buffer.length - start < 5) return null;
  const descriptor = buffer[start + 4]!;
  if (descriptor & 0x18) return undefined;
  const sizeFlag = descriptor >>> 6, single = (descriptor & 0x20) !== 0, dictionary = descriptor & 0x03;
  let offset = start + 5 + (single ? 0 : 1) + (dictionary === 3 ? 4 : dictionary) + (sizeFlag === 0 ? (single ? 1 : 0) : 1 << sizeFlag);
  for (;;) {
    if (buffer.length - offset < 3) return null;
    const header = buffer.readUIntLE(offset, 3), type = (header >>> 1) & 0x03;
    if (type === 3) return undefined;
    offset += 3 + (type === 1 ? 1 : header >>> 3);
    if (offset > buffer.length) return null;
    if (header & 1) break;
  }
  if (descriptor & 0x04) offset += 4;
  return offset <= buffer.length ? offset : null;
}
