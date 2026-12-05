import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import type { PaseoApi } from "../server/paseo-types";
import { TokenSessions, tokenSessionId } from "../server/token-session";
import { TokenIngester } from "../server/tokens/ingester";
import { defaultRoots, providerRoots, providerSource } from "../server/tokens/roots";
import { LocalTokenCallSource } from "../server/tokens/source";
import { TokenStore } from "../server/tokens/store";
import type { LedgerCall } from "../server/tokens/types";
import { cacheHitRate, tokenInput, tokenSnapshotSchema, WHOLE_TURN_SOURCES } from "../shared/tokens";

// Fictional sessions in the shape Command Code 1.94.0 writes (`~/.commandcode/projects/<cwd slug>/<session>.jsonl`, #47):
// a `session` header, then entries. A step's messages are written together once its tools have run, so they share one
// `timestamp`; a message's own `meta.createdAt` is when it was made. Values are invented.
const NOW = Date.parse("2026-12-04T12:00:00Z"), MINUTE = 60_000;
const iso = (at: number) => new Date(at).toISOString();
const line = (row: unknown) => JSON.stringify(row) + "\n";
const MODEL = "deepseek/deepseek-v4.1-flash";

const header = (id: string, cwd: string, created: number, parentSession?: string) =>
  ({ type: "session", version: 3, id, timestamp: iso(created), cwd, ...(parentSession ? { parentSession } : {}) });
const prompt = (id: string, written: number, created: number, extra: Record<string, unknown> = {}) => ({ type: "message", id, parentId: null, timestamp: iso(written),
  message: { role: "user", content: [{ type: "text", text: "PRIVATE_PROMPT" }], meta: { source: "user", createdAt: created } }, ...extra });
const toolResult = (id: string, written: number) => ({ type: "message", id, parentId: null, timestamp: iso(written),
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "PRIVATE_TOOL_OUTPUT" }], meta: { source: "tool" } } });
interface Usage { input: number; cacheRead?: number; cacheWrite?: number; output: number }
/** An assistant reply: `usage.inputTokens` includes the cache reads and writes. `ended` null: no `meta.createdAt`. */
const reply = (id: string, written: number, ended: number | null, usage: Usage | null, model = MODEL) => ({ type: "message", id, parentId: null, timestamp: iso(written),
  message: { role: "assistant", content: [{ type: "text", text: "PRIVATE_OUTPUT" }, { type: "thinking", thinking: "PRIVATE_THINKING" }], ...(ended === null ? {} : { meta: { source: "model", createdAt: ended } }) },
  ...(usage ? { usage: { inputTokens: usage.input, outputTokens: usage.output, cacheReadTokens: usage.cacheRead ?? 0, cacheWriteTokens: usage.cacheWrite ?? 0, costUsd: 0.000958 }, model, effort: "max" } : {}) });

/** A session log in a project directory. The directory name is Command Code's lossy slug of the cwd, never read back. */
async function session(projects: string, slug: string, rows: unknown[]): Promise<string> {
  const dir = join(projects, slug), id = (rows[0] as { id: string }).id, path = join(dir, `${id}.jsonl`);
  await mkdir(dir, { recursive: true });
  await writeFile(path, rows.map(line).join(""));
  return path;
}

async function ingest(run: (projects: string, ingester: TokenIngester, calls: Map<string, LedgerCall>) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "tokens-commandcode-")), projects = join(root, "projects"), calls = new Map<string, LedgerCall>();
  await mkdir(projects, { recursive: true });
  const ingester = new TokenIngester({ roots: [{ source: "commandcode", path: projects }], now: () => NOW, onCall: call => { calls.set(call.key, call); } });
  try { await run(projects, ingester, calls); } finally { await ingester.close(); await rm(root, { recursive: true, force: true }); }
}
const byEnd = (calls: Map<string, LedgerCall>) => [...calls.values()].sort((a, b) => a.at - b.at);

test("Command Code: assistant usage only, cache split out of the inclusive input, response time from meta.createdAt; sidecars are never read", () => ingest(async (projects, ingester, calls) => {
  const S = "47175c43-1035-482b-afa0-435cf5ca1772", T0 = NOW - 30 * MINUTE, cwd = "/home/me/work/app.v2";
  const path = await session(projects, "home-me-work-app-v2", [
    header(S, cwd, T0 - MINUTE),
    // Step 1, written once its tool ran (T0 + 20 s): the prompt (made at T0), the reply (done at T0 + 8 s) and the tool result.
    prompt("u0000001", T0 + 20_000, T0), reply("a0000001", T0 + 20_000, T0 + 8_000, { input: 25_714, cacheRead: 20_000, cacheWrite: 1_000, output: 291 }), toolResult("t0000001", T0 + 20_000),
    // Step 2 started when step 1 was written and ended at T0 + 26 s.
    reply("a0000002", T0 + 30_000, T0 + 26_000, { input: 33_666, cacheRead: 25_000, output: 500 }), toolResult("t0000002", T0 + 30_000),
    { type: "model_change", id: "m0000001", parentId: null, timestamp: iso(T0 + 31_000), model: "other/model" },
    // A reply without meta.createdAt ends at its timestamp, with no response time; its model is its own.
    reply("a0000003", T0 + 40_000, null, { input: 38_090, cacheRead: 33_536, output: 291 }, "other/model"),
    // Cache counters above the input are clamped to it.
    prompt("u0000002", T0 + 50_000, T0 + 45_000), reply("a0000004", T0 + 50_000, T0 + 48_000, { input: 100, cacheRead: 80, cacheWrite: 50, output: 10 }),
    // Not calls: an interrupted reply (no usage), an all-zero usage, usage on a user message, usage on another entry type.
    reply("a0000005", T0 + 60_000, T0 + 59_000, null), reply("a0000006", T0 + 61_000, T0 + 60_500, { input: 0, output: 0 }),
    prompt("u0000003", T0 + 62_000, T0 + 62_000, { usage: { inputTokens: 999_999, outputTokens: 999, cacheReadTokens: 0, cacheWriteTokens: 0 }, model: MODEL }),
    { type: "label", id: "l0000001", parentId: null, timestamp: iso(T0 + 63_000), usage: { inputTokens: 888_888, outputTokens: 888 } },
  ]);
  // Sidecars beside the log, here holding rows shaped like usage-bearing replies: never logs.
  const decoy = line(reply("d0000001", T0 + 70_000, T0 + 69_000, { input: 777_777, output: 777 }));
  await writeFile(join(projects, "home-me-work-app-v2", `${S}.checkpoints.jsonl`), decoy);
  await writeFile(join(projects, "home-me-work-app-v2", `${S}.prompts.jsonl`), decoy);
  await writeFile(join(projects, "home-me-work-app-v2", `${S}.meta.json`), JSON.stringify({ title: "PRIVATE_TITLE" }));
  await writeFile(join(projects, "trusted-projects.json"), "{}");

  await ingester.backfillAll();
  assert.deepEqual(byEnd(calls).map(call => [call.sessionId, call.cwd, call.model, call.input, call.cacheRead, call.cacheWrite, call.output, call.reasoning, call.at, call.start, call.calls ?? 1, call.subagent]), [
    [S, cwd, MODEL, 4_714, 20_000, 1_000, 291, 0, T0 + 8_000, T0, 1, false],
    [S, cwd, MODEL, 8_666, 25_000, 0, 500, 0, T0 + 26_000, T0 + 20_000, 1, false],
    [S, cwd, "other/model", 4_554, 33_536, 0, 291, 0, T0 + 40_000, null, 1, false],
    [S, cwd, MODEL, 0, 80, 20, 10, 0, T0 + 48_000, T0 + 45_000, 1, false],
  ]);
  // Everything the model read is the reported input, and the hit rate is the cached share of it (not cached ÷ (input + cached)).
  const third = byEnd(calls)[2]!;
  assert.equal(tokenInput(third), 38_090);
  assert.equal(cacheHitRate(third)!.toFixed(3), (33_536 / 38_090).toFixed(3));
  assert.deepEqual([...ingester.files.keys()].map(file => basename(file)), [`${S}.jsonl`]);
  assert.equal(ingester.roots[0]!.files, 1);
  assert.equal(WHOLE_TURN_SOURCES.commandcode, false);

  // Read on from where it stopped: a new step counts, and a partial line waits for its newline.
  const bytes = ingester.diagnostics.bytesRead, next = line(reply("a0000007", NOW - MINUTE, NOW - 70_000, { input: 42_360, cacheRead: 38_000, output: 120 }));
  await appendFile(path, next.slice(0, 40));
  await ingester.poll(true);
  assert.equal(calls.size, 4);
  await appendFile(path, next.slice(40));
  await ingester.poll(true);
  assert.equal(calls.size, 5);
  // Only the new line was read: the partial piece twice (it is read again once complete), nothing before it.
  assert.equal(ingester.diagnostics.bytesRead - bytes, Buffer.byteLength(next) + 40);
  assert.ok(!JSON.stringify([...ingester.files.values()]).includes("PRIVATE_"));
}));

test("Command Code: the entries a fork or clone copies count once, for the session that wrote them", () => ingest(async (projects, ingester, calls) => {
  const P = "aaaaaaaa-0000-4000-8000-00000000000a", F = "bbbbbbbb-0000-4000-8000-00000000000b", C = "cccccccc-0000-4000-8000-00000000000c";
  const at = (minutes: number) => NOW - minutes * MINUTE;
  const p1 = reply("p0000001", at(168), at(169), { input: 1_000, cacheRead: 900, output: 100 }), p2 = reply("p0000002", at(160), at(161), { input: 2_000, cacheRead: 1_800, output: 200 });
  const head = [prompt("u0000001", at(168), at(170)), p1, toolResult("t0000001", at(168)), p2];
  // P wrote p1 and p2; a fork at 120 minutes made F, which copied them (ids and timestamps kept, parentId rewritten) and wrote f3;
  // then the user went back to P for p4. F is older on disk than P, so the first import reads it first.
  const original = await session(projects, "home-me-app", [header(P, "/home/me/app", at(171)), ...head, reply("p0000004", at(10), at(11), { input: 4_000, cacheRead: 3_600, output: 400 })]);
  const fork = await session(projects, "home-me-app", [header(F, "/home/me/app", at(120), original), ...head.map(row => ({ ...row, parentId: "ffffffff" })),
    reply("f0000003", at(20), at(21), { input: 3_000, cacheRead: 2_700, output: 300 })]);
  await utimes(fork, new Date(at(20)), new Date(at(20))); await utimes(original, new Date(at(10)), new Date(at(10)));
  await ingester.backfillAll();
  assert.deepEqual(byEnd(calls).map(call => [call.sessionId, call.output]), [[P, 100], [P, 200], [F, 300], [P, 400]]);
  assert.equal(ingester.diagnostics.duplicates, 2);
  assert.deepEqual([ingester.files.get(fork)!.state.hasForks, ingester.files.get(fork)!.state.forkedAt], [true, at(120)]);
  assert.deepEqual([ingester.files.get(original)!.state.hasForks, ingester.files.get(original)!.state.forkedAt], [false, undefined]);
  assert.deepEqual(ingester.files.get(fork)!.state.links, [P]);
  // The fork's history in 复盘 includes the conversation it continues.
  const history = await new LocalTokenCallSource(ingester).callsForSessions([F]);
  assert.equal(history?.source, "commandcode");
  assert.deepEqual(history?.calls.map(call => call.output).sort((a, b) => a - b), [100, 200, 300, 400]);

  // A clone into another project, made while watching: only what it writes itself is new.
  await session(projects, "home-me-other", [header(C, "/home/me/other", at(5), original), ...head, reply("p0000004", at(10), at(11), { input: 4_000, cacheRead: 3_600, output: 400 }),
    reply("c0000005", at(2), at(3), { input: 5_000, cacheRead: 4_500, output: 500 })]);
  await ingester.poll(true);
  assert.deepEqual(byEnd(calls).map(call => [call.sessionId, call.cwd, call.output]), [
    [P, "/home/me/app", 100], [P, "/home/me/app", 200], [F, "/home/me/app", 300], [P, "/home/me/app", 400], [C, "/home/me/other", 500]]);
  assert.equal(ingester.diagnostics.duplicates, 5);
}));

test("Command Code: a fork whose original log is gone still counts what it copied, once", () => ingest(async (projects, ingester, calls) => {
  const F = "dddddddd-0000-4000-8000-00000000000d", gone = join(projects, "home-me-app", "eeeeeeee-0000-4000-8000-00000000000e.jsonl");
  await session(projects, "home-me-app", [header(F, "/home/me/app", NOW - 60 * MINUTE, gone),
    reply("e0000001", NOW - 90 * MINUTE, NOW - 91 * MINUTE, { input: 100, output: 10 }), reply("g0000002", NOW - 30 * MINUTE, NOW - 31 * MINUTE, { input: 200, output: 20 })]);
  await ingester.backfillAll();
  assert.deepEqual(byEnd(calls).map(call => [call.sessionId, call.output]), [[F, 10], [F, 20]]);
  assert.equal(ingester.diagnostics.duplicates, 0);
}));

test("Command Code: roots, provider recognition and the plugin sessionId envelope", async () => {
  const home = "/home/me", paths = (env: Record<string, string>) => defaultRoots({ home, env }).filter(root => root.source === "commandcode").map(root => root.path);
  assert.deepEqual(paths({}), ["/home/me/.commandcode/projects"]);
  assert.deepEqual(paths({ COMMANDCODE_HOME: "/srv/cc" }), ["/srv/cc/projects", "/home/me/.commandcode/projects"]);
  // The provider plugin extends nothing: its id names it. Over ACP, by the names Command Code installs, except Windows' `cmd`.
  assert.equal(providerSource("commandcode", {}), "commandcode");
  assert.equal(providerSource("cc-work", { extends: "commandcode" }), "commandcode");
  for (const command of [["commandcode", "acp"], ["/usr/local/bin/command-code", "acp"], ["cmdc", "acp"], ["env", "OPENAI_BASE_URL=http://x", "commandcode", "acp"], ["commandcode.cmd", "acp"]]) {
    assert.equal(providerSource("my-cc", { extends: "acp", command }), "commandcode", command.join(" "));
  }
  for (const command of [["cmd", "/c", "x"], ["commander", "acp"]]) assert.equal(providerSource("other", { extends: "acp", command }), null, command.join(" "));
  // COMMANDCODE_HOME set for a provider is read as another home (the CLI itself only follows HOME).
  const found = await providerRoots({ "cc-team": { extends: "acp", command: ["commandcode", "acp"], env: { COMMANDCODE_HOME: "/srv/cc-team" } } }, { home, env: {} });
  assert.deepEqual(found.map(root => [root.source, root.path, root.provider, root.via]), [["commandcode", "/srv/cc-team/projects", "cc-team", "env"]]);

  const id = "47175c43-1035-482b-afa0-435cf5ca1772", envelope = (data: unknown, version = 1) => ({ sessionId: `plugin:${JSON.stringify({ version, data })}` });
  assert.equal(tokenSessionId("commandcode", envelope({ sessionId: id })), id);
  assert.equal(tokenSessionId("commandcode", envelope({ sessionId: ` ${id} ` })), id);
  assert.equal(tokenSessionId("commandcode", { sessionId: id }), id);
  assert.equal(tokenSessionId("commandcode", envelope({ sessionId: id }, 2)), null);
  assert.equal(tokenSessionId("commandcode", envelope({ conversationId: id })), null, "only Antigravity reads conversationId");
  assert.equal(await new TokenSessions({ home, env: {}, now: () => NOW }).resolve("commandcode", envelope({ sessionId: id })), id);
});

test("Command Code on the Token page: a session is linked to the agent whose envelope names it; one no agent names stays unlinked", async () => {
  const root = await mkdtemp(join(tmpdir(), "tokens-commandcode-store-")), projects = join(root, "projects"), directory = join(root, "ledger");
  const M = "11111111-1111-4111-8111-111111111111", U = "22222222-2222-4222-8222-222222222222";
  await session(projects, "home-me-app", [header(M, "/home/me/app", NOW - 20 * MINUTE), prompt("u0000001", NOW - 10 * MINUTE, NOW - 11 * MINUTE),
    reply("a0000001", NOW - 10 * MINUTE, NOW - 10.5 * MINUTE, { input: 10_000, cacheRead: 9_000, output: 300 })]);
  await session(projects, "home-me-app", [header(U, "/home/me/app", NOW - 20 * MINUTE), reply("b0000001", NOW - 5 * MINUTE, null, { input: 2_000, cacheRead: 1_000, output: 50 })]);
  const persistence = { provider: "commandcode", sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: M } })}` };
  const agent = { id: "cc-agent", cwd: "/home/me/app", createdAt: iso(NOW - 30 * MINUTE), provider: "commandcode", status: "idle", title: "Command Code agent", persistence };
  const host = { config: { get: async () => ({ config: { providers: {} } }) }, agents: { list: async () => ({ entries: [{ agent }], pageInfo: { hasMore: false } }) } } as unknown as PaseoApi;
  let store = new TokenStore({ roots: [{ source: "commandcode", path: projects }], directory, now: () => NOW, poll: false });
  try {
    await store.ready;
    const snap = tokenSnapshotSchema.parse(await store.read({ range: "7d", utcOffsetMinutes: 0 }, host));
    assert.deepEqual([snap.totals.calls, snap.totals.input, snap.totals.cacheRead, snap.totals.output], [2, 2_000, 10_000, 350]);
    assert.deepEqual(snap.sources.map(row => [row.key, row.label, row.calls]), [["commandcode", "Command Code", 2]]);
    assert.deepEqual(snap.sessions.map(row => [row.sessionId, row.source, row.agentId]), [[M, "commandcode", "cc-agent"], [U, "commandcode", null]]);
    // The unlinked session is a terminal run of the same harness: it counts in the harness's row, as other sources' do.
    assert.deepEqual(snap.providers?.map(row => [row.key, row.calls, row.sessions]), [["commandcode", 2, 2]]);
    assert.equal(snap.paseoShare?.toFixed(3), (10_300 / 12_350).toFixed(3));
    // The linked session's call has a response time (its prompt at 11 minutes, its reply at 10.5): 300 tokens in 30 s.
    assert.deepEqual([snap.records.fastest?.tps, snap.records.fastest?.output, snap.records.fastest?.at], [10, 300, iso(NOW - 10.5 * MINUTE)]);

    // A restart reads nothing again; the ledger keeps no prompt, output or title.
    await store.close();
    store = new TokenStore({ roots: [{ source: "commandcode", path: projects }], directory, now: () => NOW, poll: false });
    await store.ready;
    assert.equal(tokenSnapshotSchema.parse(await store.read({ range: "7d", utcOffsetMinutes: 0 }, host)).totals.calls, 2);
    assert.equal(store.ingester.diagnostics.bytesRead, 0);
    await store.flush();
    const persisted = await readFile(join(directory, "tokens.json"), "utf8");
    for (const secret of ["PRIVATE_PROMPT", "PRIVATE_OUTPUT", "PRIVATE_THINKING", "PRIVATE_TOOL_OUTPUT", "Command Code agent"]) assert.ok(!persisted.includes(secret), secret);
  } finally {
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});
