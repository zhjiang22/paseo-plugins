import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { constants, zstdCompressSync } from "node:zlib";
import type { PaseoApi } from "@getpaseo/client";
import { dshSessionId, dshZstd, zstdFrameEnd } from "../server/tokens/dsh-log";
import { TokenIngester } from "../server/tokens/ingester";
import { defaultRoots, dshPatchSessionRoots, dshProfileRoots } from "../server/tokens/roots";
import { LocalTokenCallSource } from "../server/tokens/source";
import { TokenStore } from "../server/tokens/store";
import { callKey } from "../server/tokens/values";
import type { LedgerCall, LogRoot } from "../server/tokens/types";

// DeepSeek Harness session logs as `@deepseek-ai/dsh` 0.2.2-rc.5 (npm `latest`) and 0.2.3-alpha.3 write them (#25): format 4,
// `$DSH_HOME/sessions/--<cwd>--/<session>/session.v4.jsonl.zstd`, the header in a frame of its own and one checksummed Zstandard
// frame per durable append. Record shapes follow the published persistence catalog (`docs/persistence-catalog.md`,
// `SessionHeader`, `SessionEvent`, `TokenUsage`, `AssistantStreamRecord`); ids, texts and counts are invented.
const NOW = Date.parse("2026-11-20T12:00:00Z");
const DAY = 86_400_000;
const ROUTE = { provider: "deepseek-official", model: "deepseek-v4-flash" };
const MODEL = "deepseek-official:deepseek-v4-flash";
const SESSION = "0b9a7c1e-4d2f-4c55-9e61-7a3b5c1d2e01";

type Row = Record<string, unknown>;
const header = (id: string, createdAt: number, extra: Row = {}): Row => ({ type: "session", version: 4, id, createdAt, cwd: "/home/me/app", isSeeded: false, delegationDepth: 0, ...extra });
const usage = (input: number, output: number, cacheRead = 0, cacheWrite = 0, reasoning = 0) =>
  ({ inputTokens: input, outputTokens: output, totalTokens: input + cacheRead + cacheWrite + output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, reasoningTokens: reasoning });
/** A session's events, numbered from 0 like dsh's `seq`. */
class Events {
  seq = 0;
  event(type: string, time: number, data: Row): Row { return { type, seq: this.seq++, time, data }; }
  /** One model call: its step, request header, an optional streamed reasoning chunk, and its settlement. */
  call(turn: number, step: number, start: number, end: number, tokens: ReturnType<typeof usage> | null, options: { attempt?: boolean; streamOnly?: boolean; header?: boolean; route?: typeof ROUTE } = {}): Row[] {
    const route = options.route ?? ROUTE, rows = [this.event("step/start", start, { turn, step })];
    if (options.header !== false) rows.push(this.event("request/header", start + 3, { header: { config: { ...route, reasoningEffort: "high" } }, reason: "initial" }));
    const stream: Row[] = [{ type: "reasoning-chunks", time0: start + 400, index: 0, dt: [0, 12], texts: ["PRIVATE_", "REASONING"] }];
    if (tokens) stream.push({ type: "chunk", time: end - 5, chunk: { type: "usage", usage: tokens } });
    stream.push({ type: "chunk", time: end - 4, chunk: options.attempt ? { type: "finish", reason: { kind: "error" }, failure: { message: "overloaded", code: "OVERLOADED" } } : { type: "finish", reason: { kind: "stop" } } });
    rows.push(options.attempt
      ? this.event("assistant/attempt", end, { turn, step, stream })
      : this.event("assistant/message", end, { turn, step, stream, ...(tokens && !options.streamOnly ? { usage: tokens } : {}),
        message: { id: `msg-${turn}-${step}-${end}`, role: "assistant", content: [{ type: "text", text: "PRIVATE_OUTPUT" }], source: { kind: "model", ...route } } }));
    return rows;
  }
  user(time: number, text = "PRIVATE_PROMPT"): Row { return this.event("user/message", time, { id: `msg-u-${time}`, role: "user", content: [{ type: "text", text }], source: { kind: "user" } }); }
  tool(turn: number, step: number, time: number): Row[] {
    return [this.event("tool/call", time, { turn, step, callId: `call-${time}`, name: "read_file", arguments: "{\"path\":\"PRIVATE_PATH\"}" }),
      this.event("tool/result", time + 50, { turn, step, message: { id: `msg-t-${time}`, role: "tool", toolCallId: `call-${time}`, content: [{ type: "text", text: "PRIVATE_TOOL_OUTPUT" }], source: { kind: "tool", callId: `call-${time}` } } }),
      this.event("step/end", time + 51, { turn, step })];
  }
}
const lines = (rows: Row[]) => rows.map(row => JSON.stringify(row) + "\n").join("");
/** One durable append as dsh writes it: a checksummed Zstandard frame. */
const frame = (rows: Row[]) => zstdCompressSync(Buffer.from(lines(rows)), { params: { [constants.ZSTD_c_checksumFlag]: 1 } });
/** The session's own folder under a dsh `sessions` root (a project folder named after the cwd, then the session id). */
const sessionDir = (root: string, id: string) => join(root, "--home-me-app--", id);
async function writeLog(root: string, id: string, batches: Row[][], compressed = true): Promise<string> {
  const dir = sessionDir(root, id), path = join(dir, compressed ? "session.v4.jsonl.zstd" : "session.v4.jsonl");
  await mkdir(dir, { recursive: true });
  await writeFile(path, compressed ? Buffer.concat(batches.map(frame)) : batches.map(lines).join(""));
  return path;
}

async function ingest(roots: (root: string) => LogRoot[], run: (root: string, ingester: TokenIngester, calls: Map<string, LedgerCall>, threads: Array<[string, string]>) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "tokens-dsh-")), calls = new Map<string, LedgerCall>(), threads: Array<[string, string]> = [];
  const ingester = new TokenIngester({ roots: roots(root), now: () => NOW, onCall: call => { calls.set(call.key, call); }, onThread: (child, parent) => { threads.push([child, parent]); } });
  try { await run(root, ingester, calls, threads); } finally { await ingester.close(); await rm(root, { recursive: true, force: true }); }
}
const row = (call: LedgerCall) => [call.sessionId, call.cwd, call.model, call.input, call.cacheRead, call.cacheWrite, call.output, call.reasoning, call.at, call.start, call.subagent];

test("dsh 0.2.2-rc.5 from npm writes no cost ledger; its session logs give the DeepSeek Harness row (#25)", async () => {
  const home = await mkdtemp(join(tmpdir(), "tokens-dsh-home-")), calls = new Map<string, LedgerCall>();
  // The reporter's home: storages/ holds only the projection cache and the workspace list; the sessions are under sessions/.
  await mkdir(join(home, ".dsh", "storages", "session_projcache", "sessions"), { recursive: true });
  await writeFile(join(home, ".dsh", "storages", "workspace.json"), "{}");
  const sessions = join(home, ".dsh", "sessions"), log = new Events(), t1 = NOW - 600_000, t2 = NOW - 300_000;
  const path = await writeLog(sessions, SESSION, [
    [header(SESSION, NOW - 900_000, { agentPreset: "default" })],
    [log.user(t1 - 10), log.event("request/context", t1 - 5, { ...ROUTE, contextWindow: 1_000_000 }), ...log.call(1, 0, t1, t1 + 4_000, usage(1_200, 300, 5_000, 0, 120)), ...log.tool(1, 0, t1 + 4_100)],
    // The second call reports its usage only in its stream (dsh-token-meter reads the last usage chunk then).
    [...log.call(1, 1, t2, t2 + 2_500, usage(50, 80, 6_400), { streamOnly: true, header: false }), log.event("step/end", t2 + 2_600, { turn: 1, step: 1 }), log.event("turn/end", t2 + 2_601, { turn: 1, reason: { kind: "completed" } })],
  ]);
  const ingester = new TokenIngester({ roots: defaultRoots({ home, env: {} }).filter(root => root.source === "dsh"), now: () => NOW, onCall: call => { calls.set(call.key, call); } });
  try {
    await ingester.backfillAll();
    assert.deepEqual([...calls.values()].map(row), [
      [SESSION, "/home/me/app", MODEL, 1_200, 5_000, 0, 300, 120, t1 + 4_000, t1 + 3, false],
      [SESSION, "/home/me/app", MODEL, 50, 6_400, 0, 80, 0, t2 + 2_500, t2, false],
    ], "one call per model call: uncached input, cache reads, output with its reasoning, the route, the session's cwd and the response time");
    assert.deepEqual(ingester.roots.map(root => [root.path.slice(home.length), root.files, root.error]), [["/.dsh/storages/cost-meter", 0, null], ["/.dsh/sessions", 1, null]]);
    const state = JSON.stringify([...ingester.files.values()]);
    assert.ok(!/PRIVATE/.test(state), "no prompt, output, reasoning or tool text is kept");
    assert.equal(ingester.files.get(path)!.offset, (await stat(path)).size, "every frame was read");
  } finally { await ingester.close(); await rm(home, { recursive: true, force: true }); }
});

test("dsh: a retried attempt counts again; a later report of the same attempt replaces it, as dsh's token meter totals them", () => ingest(root => [{ source: "dsh", path: root }], async (root, ingester, calls) => {
  const log = new Events(), t = NOW - 600_000;
  await writeLog(root, SESSION, [[header(SESSION, t - 60_000)], [
    // Turn 2, step 0: an attempt fails after the provider billed it; llm-retry waits, then the retry succeeds. Both are billed.
    ...log.call(2, 0, t, t + 1_000, usage(900, 10), { attempt: true }),
    log.event("llm/retry", t + 1_001, { retryId: "r1", turn: 2, step: 0, provider: ROUTE.provider, mode: "normal", policyKey: "k", retry: 1, maxRetries: 5, delayMs: 2_000, failure: { message: "overloaded", code: "OVERLOADED" } }),
    log.event("llm/retry-started", t + 3_000, { retryId: "r1", turn: 2, step: 0, retry: 1 }),
    log.event("assistant/message", t + 6_000, { turn: 2, step: 0, stream: [], usage: usage(900, 200, 100), message: { id: "m2", role: "assistant", content: [], source: { kind: "model", ...ROUTE } } }),
    // Step 1: a second report for the same attempt, with no retry between, replaces the first.
    ...log.call(2, 1, t + 7_000, t + 8_000, usage(100, 5), { attempt: true }),
    log.event("assistant/message", t + 9_000, { turn: 2, step: 1, stream: [], usage: usage(100, 50), message: { id: "m3", role: "assistant", content: [], source: { kind: "model", ...ROUTE } } }),
  ]]);
  await ingester.backfillAll();
  assert.deepEqual([...calls.values()].map(call => [call.input, call.cacheRead, call.output, call.at, call.start]), [
    [900, 0, 10, t + 1_000, t + 3],
    [900, 100, 200, t + 6_000, t + 3_000],
    [100, 0, 50, t + 9_000, t + 7_003],
  ], "the retry's request starts when it is started; the replaced report keeps one call");
  assert.equal(ingester.diagnostics.calls, 3);
  assert.equal(ingester.diagnostics.corrections, 1);
}));

test("dsh: a fork's copied history is its source's, at any depth; subagent sessions count for the session that created them", () => ingest(root => [{ source: "dsh", path: root }], async (root, ingester, calls, threads) => {
  const parent = "p-0001", fork = "f-0002", forkOfFork = "g-0003", subagent = "s-0004", forkedSubagent = "x-0005", t = NOW - 3_600_000;
  const p = new Events(), parentRows = [...p.call(1, 0, t, t + 2_000, usage(1_000, 100)), ...p.tool(1, 0, t + 2_100)];
  await writeLog(root, parent, [[header(parent, t - 1_000)], parentRows]);
  // A fork copies its source's events and marks the cut (buildForkSeed: the marker carries the last copied event's time).
  const seed = (rows: Row[]) => [...rows, { type: "session/end-seed", seq: rows.length, time: rows.at(-1)!.time, data: { inherited: true } }];
  const f = new Events(); f.seq = parentRows.length + 1;
  const forkRows = [...seed(parentRows), ...f.call(2, 0, t + 600_000, t + 601_000, usage(2_000, 200))];
  await writeLog(root, fork, [[header(fork, t + 500_000, { isSeeded: true })], forkRows]);
  // A fork of the fork: its copy holds the first fork's marker too, and the first fork's own call, older than this fork.
  const g = new Events(); g.seq = forkRows.length + 1;
  await writeLog(root, forkOfFork, [[header(forkOfFork, t + 900_000, { isSeeded: true })], seed(forkRows), g.call(3, 0, t + 1_000_000, t + 1_001_000, usage(3_000, 300))]);
  // A spawned subagent's own session, and a fork-backed one (a copy of the parent's history, then its own work).
  const s = new Events();
  await writeLog(root, subagent, [[header(subagent, t + 100_000, { parentSession: parent, origin: "subagent", delegationDepth: 1 })], s.call(1, 0, t + 110_000, t + 111_000, usage(400, 40))]);
  const x = new Events(); x.seq = parentRows.length + 1;
  await writeLog(root, forkedSubagent, [[header(forkedSubagent, t + 200_000, { parentSession: parent, origin: "subagent", isSeeded: true, delegationDepth: 1 })], seed(parentRows), x.call(2, 0, t + 210_000, t + 211_000, usage(500, 50))]);
  await ingester.backfillAll();
  assert.deepEqual([...calls.values()].map(call => [call.sessionId, call.input, call.output, call.subagent]).sort(), [
    [forkOfFork, 3_000, 300, false], [fork, 2_000, 200, false], [parent, 1_000, 100, false], [subagent, 400, 40, true], [forkedSubagent, 500, 50, true],
  ].sort(), "each call once, in the session that made it");
  assert.deepEqual(threads.sort(), [[forkedSubagent, parent], [subagent, parent]].sort(), "subagent sessions link to their creator; ordinary forks do not");
  // An execution review of the parent reads its subagents' logs too (their links name it).
  const source = new LocalTokenCallSource(ingester);
  const review = await source.callsForSessions([parent]);
  assert.equal(review?.source, "dsh");
  assert.deepEqual(review!.calls.map(call => [call.input, call.subagent]).sort(), [[1_000, false], [400, true], [500, true]].sort());
}));

test("dsh: on the Token page a subagent's session is part of its creator's, which counts its calls as subagent calls", async () => {
  const home = await mkdtemp(join(tmpdir(), "tokens-dsh-subagent-")), sessions = join(home, ".dsh", "sessions"), t = NOW - 3_600_000;
  await writeLog(sessions, "p-0001", [[header("p-0001", t - 1_000)], new Events().call(1, 0, t, t + 2_000, usage(1_000, 100))]);
  await writeLog(sessions, "s-0004", [[header("s-0004", t + 100_000, { parentSession: "p-0001", origin: "subagent", delegationDepth: 1 })], new Events().call(1, 0, t + 110_000, t + 111_000, usage(400, 40))]);
  // A side conversation forked from the session (dsh 0.2.3) is the user's own, not a subagent's.
  await writeLog(sessions, "c-0006", [[header("c-0006", t + 200_000, { parentSession: "p-0001", origin: "side" })], new Events().call(1, 0, t + 210_000, t + 211_000, usage(20, 2))]);
  const store = new TokenStore({ directory: join(home, "data"), roots: [{ source: "dsh", path: sessions }], now: () => NOW, poll: false });
  try {
    await store.ready;
    const result = await store.read({ range: "7d", utcOffsetMinutes: 0 });
    if (result.mode !== "full") throw new Error("full expected");
    assert.deepEqual(result.sessions.map(session => [session.sessionId, session.source, session.calls, session.input, session.subagentCalls]).sort(), [
      ["c-0006", "dsh", 1, 20, 0], ["p-0001", "dsh", 2, 1_400, 1],
    ]);
  } finally { await store.close(); await rm(home, { recursive: true, force: true }); }
});

test("dsh: frames are read as they complete; a torn tail waits, and dsh's repair of it is read once", () => ingest(root => [{ source: "dsh", path: root }], async (root, ingester, calls) => {
  const log = new Events(), t = NOW - 600_000;
  const path = await writeLog(root, SESSION, [[header(SESSION, t - 60_000)], log.call(1, 0, t, t + 1_000, usage(100, 10))]);
  await ingester.backfillAll();
  assert.equal(calls.size, 1);
  const file = ingester.files.get(path)!, whole = (await stat(path)).size;
  // dsh is writing the next append: half a frame is on disk.
  const next = frame(log.call(1, 1, t + 2_000, t + 3_000, usage(200, 20)));
  await appendFile(path, next.subarray(0, 9));
  await ingester.poll(true);
  assert.equal(calls.size, 1, "an incomplete frame is not read");
  assert.deepEqual([file.offset, file.partialBytes], [whole, 9]);
  // dsh crashed; when it opens the session again it cuts the torn bytes, writes back what was complete, then appends anew.
  await truncate(path, whole);
  await appendFile(path, Buffer.concat([next, frame(log.call(1, 2, t + 4_000, t + 5_000, usage(300, 30)))]));
  await ingester.poll(true);
  assert.deepEqual([...calls.values()].map(call => [call.input, call.output]), [[100, 10], [200, 20], [300, 30]]);
  assert.equal(ingester.diagnostics.calls, 3, "each once");
  assert.deepEqual([file.offset, file.partialBytes], [(await stat(path)).size, 0]);
  // Unchanged: nothing is read again.
  const bytes = ingester.diagnostics.bytesRead;
  await ingester.poll(true);
  assert.equal(ingester.diagnostics.bytesRead, bytes);
  // Frame boundaries come from the headers alone: a frame is complete only with its last block and checksum.
  const buffer = frame([header(SESSION, t)]);
  assert.equal(zstdFrameEnd(buffer, 0), buffer.length);
  assert.equal(zstdFrameEnd(buffer.subarray(0, buffer.length - 1), 0), null);
  assert.equal(zstdFrameEnd(Buffer.from("{\"type\":\"session\"}\n"), 0), undefined);
}));

test("dsh: an uncompressed log (`compression: none`) is read as lines; other formats and generations are not read", () => ingest(root => [{ source: "dsh", path: root }], async (root, ingester, calls) => {
  const log = new Events(), t = NOW - 600_000;
  await writeLog(root, "plain-1", [[header("plain-1", t - 60_000)], log.call(1, 0, t, t + 1_000, usage(70, 7, 700))], false);
  // A session older dsh wrote (format 3) that no dsh has opened since; and a v4 file whose header is not format 4.
  const old = new Events(), dir = sessionDir(root, "old-1");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "session.v3.jsonl.zstd"), Buffer.concat([frame([{ ...header("old-1", t - 60_000), version: 3 }]), frame(old.call(1, 0, t, t + 1_000, usage(9, 9)))]));
  await writeLog(root, "future-1", [[{ ...header("future-1", t - 60_000), version: 5 }], new Events().call(1, 0, t, t + 1_000, usage(8, 8))]);
  await ingester.backfillAll();
  assert.deepEqual([...calls.values()].map(call => [call.sessionId, call.input, call.cacheRead, call.output]), [["plain-1", 70, 700, 7]]);
  assert.equal(ingester.roots[0]!.files, 2, "the v4 files are tracked; the v3 one is not a log of this reader");
}));

test("dsh: without Node's Zstandard support the log waits and its root says why", () => ingest(root => [{ source: "dsh", path: root }], async (root, ingester, calls) => {
  const decode = dshZstd.decode, t = NOW - 600_000;
  await writeLog(root, SESSION, [[header(SESSION, t - 60_000)], new Events().call(1, 0, t, t + 1_000, usage(100, 10))]);
  dshZstd.decode = null;
  try {
    await ingester.backfillAll();
    assert.equal(calls.size, 0);
    assert.equal(ingester.roots[0]!.error, "ZSTD_UNAVAILABLE");
    await ingester.poll(true);
    assert.equal(ingester.roots[0]!.error, "ZSTD_UNAVAILABLE", "still shown after the next scan");
  } finally { dshZstd.decode = decode; }
  await ingester.poll(true);
  assert.equal(calls.size, 1, "read once the decoder is there");
  assert.equal(ingester.roots[0]!.error, null);
}));

/** The cost ledger an unpublished dsh build writes (see tokens-hermes-mimo-dsh.test.ts), with one closed day. */
async function writeLedger(home: string, date: string, sessions: Array<{ id: string; at: number; input: number; output: number }>): Promise<void> {
  const meter = join(home, ".dsh", "storages", "cost-meter"), byModel = (input: number, output: number) => ({ "dsh:deepseek-v4": { input, output, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls: 1, cost: 0 } });
  await mkdir(meter, { recursive: true });
  await writeFile(join(meter, "ledger.json"), JSON.stringify({ version: 5, days: { [date]: { date, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls: sessions.length, cost: 0, byProviderModel: {},
    sessions: sessions.map(session => ({ ...session, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls: 1, cost: 0, title: "t", byProviderModel: byModel(session.input, session.output) })) } } }));
  // dsh rewrites the ledger as it goes: it is newer than the logs of the sessions it lists.
  const later = new Date(Date.now() + 60_000);
  await utimes(join(meter, "ledger.json"), later, later);
}
const dshRoots = (home: string): LogRoot[] => [{ source: "dsh", path: join(home, ".dsh", "storages", "cost-meter") }, { source: "dsh", path: join(home, ".dsh", "sessions") }];

test("dsh: a session the cost ledger counts is not counted again from its log, nor a logged one from the ledger", async () => {
  const home = await mkdtemp(join(tmpdir(), "tokens-dsh-both-")), calls = new Map<string, LedgerCall>(), t = NOW - 3 * DAY;
  // A desktop build keeping both records: session A in both, L only in the ledger, B only in a log. A's subagent S has a log of
  // its own and no row: what the ledger keeps of it, if anything, is in A's.
  await writeLog(join(home, ".dsh", "sessions"), "A", [[header("A", t - 60_000)], new Events().call(1, 0, t - 5_000, t, usage(1_000, 100))]);
  await writeLog(join(home, ".dsh", "sessions"), "S", [[header("S", t - 50_000, { parentSession: "A", origin: "subagent" })], new Events().call(1, 0, t - 45_000, t - 40_000, usage(60, 6))]);
  await writeLog(join(home, ".dsh", "sessions"), "B", [[header("B", t - 60_000)], new Events().call(1, 0, t - 5_000, t, usage(30, 3))]);
  await writeLedger(home, "2026-11-17", [{ id: "A", at: t, input: 1_000, output: 100 }, { id: "L", at: t + 1, input: 7, output: 7 }]);
  const ingester = new TokenIngester({ roots: dshRoots(home), now: () => NOW, onCall: call => { calls.set(call.key, call); } });
  try {
    await ingester.backfillAll();
    assert.deepEqual([...calls.values()].map(call => [call.sessionId, call.model, call.input, call.output]), [
      ["A", "dsh:deepseek-v4", 1_000, 100], ["L", "dsh:deepseek-v4", 7, 7], ["B", MODEL, 30, 3],
    ], "the ledger is read first: A comes from it alone, and so does what its subagent used");
    // A session counted from its log while its day is open; when the day closes the ledger lists it, and that row is dropped.
    const today = NOW - 600_000;
    await writeLog(join(home, ".dsh", "sessions"), "C", [[header("C", today - 60_000)], new Events().call(1, 0, today - 5_000, today, usage(500, 50))]);
    await ingester.poll(true);
    await writeLedger(home, "2026-11-20", [{ id: "C", at: today, input: 500, output: 50 }]);
    await ingester.poll(true);
    assert.deepEqual([...calls.values()].filter(call => call.sessionId === "C").map(call => [call.model, call.input]), [[MODEL, 500]]);
    assert.equal(ingester.diagnostics.calls, 4);
  } finally { await ingester.close(); await rm(home, { recursive: true, force: true }); }
});

test("dsh: upgrading with a cost ledger already counted, the logs add only the sessions the ledger never had", async () => {
  const home = await mkdtemp(join(tmpdir(), "tokens-dsh-upgrade-")), directory = join(home, "data"), t = NOW - 90 * DAY;
  await writeLog(join(home, ".dsh", "sessions"), "A", [[header("A", t - 60_000)], new Events().call(1, 0, t - 5_000, t, usage(1_000, 100))]);
  await writeLog(join(home, ".dsh", "sessions"), "B", [[header("B", t - 60_000)], new Events().call(1, 0, t - 5_000, t, usage(30, 3))]);
  await writeLedger(home, "2026-08-22", [{ id: "A", at: t, input: 1_000, output: 100 }]);
  const read = async (store: TokenStore) => { const result = await store.read({ range: "90d", utcOffsetMinutes: 0 }); if (result.mode !== "full") throw new Error("full expected"); return result.allTime; };
  // Before #25 only the ledger was watched, and nothing recorded which sessions it counted.
  const before = new TokenStore({ directory, roots: dshRoots(home).slice(0, 1), now: () => NOW, poll: false });
  await before.ready; await before.poll(true);
  assert.deepEqual([(await read(before)).calls, (await read(before)).input], [1, 1_000]);
  await before.close();
  const saved = JSON.parse(await readFile(join(directory, "tokens.json"), "utf8"));
  saved.seen = saved.seen.filter(([key]: [string, number]) => key !== callKey(["dsh-ledger-session", "A"]));
  for (const file of saved.files) file.state.metaSeen = false;
  await writeFile(join(directory, "tokens.json"), JSON.stringify(saved));
  let store = new TokenStore({ directory, roots: dshRoots(home), now: () => NOW, poll: false });
  try {
    await store.ready;
    assert.deepEqual([(await read(store)).calls, (await read(store)).input, (await read(store)).output], [2, 1_030, 103], "A once (from the ledger), B from its log, though both are older than the dedupe window");
    await store.close();
    store = new TokenStore({ directory, roots: dshRoots(home), now: () => NOW, poll: false }); await store.ready; await store.poll(true);
    assert.equal((await read(store)).calls, 2, "and not again after a restart");
  } finally { await store.close(); await rm(home, { recursive: true, force: true }); }
});

test("dsh: a session log's read position and fold survive a restart", async () => {
  const home = await mkdtemp(join(tmpdir(), "tokens-dsh-restart-")), directory = join(home, "data"), sessions = join(home, ".dsh", "sessions"), t = NOW - 600_000;
  const log = new Events(), options = { directory, roots: [{ source: "dsh" as const, path: sessions }], now: () => NOW, poll: false };
  // The first attempt's report is on disk when the plugin stops; its replacement and the next step come after.
  const path = await writeLog(sessions, SESSION, [[header(SESSION, t - 60_000)], log.call(1, 0, t, t + 1_000, usage(100, 1), { attempt: true })]);
  let store = new TokenStore(options);
  try {
    await store.ready; await store.flush();
    await store.close();
    await appendFile(path, Buffer.concat([
      frame([log.event("assistant/message", t + 2_000, { turn: 1, step: 0, stream: [], usage: usage(100, 40), message: { id: "m", role: "assistant", content: [], source: { kind: "model", ...ROUTE } } })]),
      frame(log.call(1, 1, t + 3_000, t + 4_000, usage(10, 4))),
    ]));
    store = new TokenStore(options); await store.ready; await store.poll(true);
    const result = await store.read({ range: "90d", utcOffsetMinutes: 0 });
    if (result.mode !== "full") throw new Error("full expected");
    assert.deepEqual([result.allTime.calls, result.allTime.input, result.allTime.output], [2, 110, 44], "the replaced report is corrected after the restart, not added");
    const saved = JSON.parse(await readFile(join(directory, "tokens.json"), "utf8"));
    assert.ok(saved.files.some((file: { state: { dshLog?: unknown } }) => file.state.dshLog), "the fold state is saved");
  } finally { await store.close(); await rm(home, { recursive: true, force: true }); }
});

test("dsh profiles share the home's session logs; a patch layer that moves them adds that folder", async () => {
  const home = await mkdtemp(join(tmpdir(), "tokens-dsh-profiles-")), dsh = join(home, ".dsh");
  try {
    const profile = async (name: string, text: string) => { await mkdir(join(dsh, "profiles", name), { recursive: true }); await writeFile(join(dsh, "profiles", name, "cordis.patch.yml"), text); };
    // The reporter's `paseo` profile composes dsh-base and dsh-web-app and moves nothing.
    await profile("paseo", "- id: system-prompt\n  config:\n    personaPrefix: ''\n- id: storage-json\n  config:\n    root: /srv/not-sessions\n");
    await profile("work", "- id: session-persistence-jsonl\n  config:\n    root: ~/dsh-work-sessions   # moved\n    compression: none\n");
    await profile("team", "- insert:\n    - id: \"session-persistence-jsonl\"\n      name: '@deepseek-ai/dsh-session-persistence-jsonl'\n      config:\n        root: \"/srv/team sessions\"\n");
    await profile("computed", "- id: session-persistence-jsonl\n  config:\n    root: !!js process.env.SESSIONS ?? '/tmp/x'\n");
    await profile(".work.staging-1", "- id: session-persistence-jsonl\n  config:\n    root: /srv/staging\n");
    await writeFile(join(dsh, "cordis.patch.yml"), "- id: session-persistence-jsonl\n  config:\n    root: !!js dshHomePath('sessions-all')\n");
    assert.deepEqual((await dshProfileRoots({ home, env: {} })).map(root => [root.source, root.path]), [
      ["dsh", join(dsh, "sessions-all")], ["dsh", "/srv/team sessions"], ["dsh", join(home, "dsh-work-sessions")],
    ], "the home's patch, then each profile's (a staging copy and a computed root are not followed)");
    assert.deepEqual(dshPatchSessionRoots("- id: session-persistence-jsonl\n  config:\n    root: relative/dir\n", dsh, home), []);
    assert.deepEqual(dshPatchSessionRoots("- id: session-persistence-jsonl\n  disabled: true\n- id: other\n  config:\n    root: /srv/other\n", dsh, home), [], "another row's root is not the sessions'");
    // Discovered with the provider config, and watched like any root.
    const store = new TokenStore({ directory: join(home, "data"), roots: [{ source: "dsh", path: join(dsh, "sessions") }], now: () => NOW, poll: false, rootContext: { home, env: {} } });
    try {
      await store.ready;
      await store.discover({ config: { get: async () => ({ requestId: "r", config: { providers: {} } }) } } as unknown as PaseoApi);
      assert.deepEqual(store.ingester.roots.map(root => root.path), [join(dsh, "sessions"), join(dsh, "sessions-all"), "/srv/team sessions", join(home, "dsh-work-sessions")]);
    } finally { await store.close(); }
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("a dsh session folder is named after its session id, escaped one UTF-16 unit at a time", () => {
  assert.equal(dshSessionId(join("/x", "--C-Users-me-app--", "abc~003Adef~007E~002E", "session.v4.jsonl.zstd")), "abc:def~.");
  assert.equal(dshSessionId(join("/x", "--p--", SESSION, "session.v4.jsonl")), SESSION);
});
