import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PaseoApi } from "../server/paseo-types";
import { StatsDirectory } from "../server/stats-directory";
import { TokenSessions } from "../server/token-session";
import { TokenIngester } from "../server/tokens/ingester";
import { DROID_TURN_FILE, initialParser, parseDroidTurns } from "../server/tokens/parser";
import { defaultRoots, DROID_PROVIDER, providerRoots, providerSource } from "../server/tokens/roots";
import { TokenStore } from "../server/tokens/store";
import type { LedgerCall, LogFile } from "../server/tokens/types";
import { createTurnUsageLedger, droidTurnUsage, isDroidTurn, repeatsLastTurn, TURN_USAGE_RETENTION_MS, type DroidTurnUsage } from "../server/turn-usage";
import { tokenSnapshotSchema, WHOLE_TURN_SOURCES } from "../shared/tokens";

// Factory Droid through the `droid-native` provider plugin (#57): Droid writes no token counts of its own, so the plugin records
// each completed turn's usage, read back from the Agent, in `<PASEO_HOME>/plugin-data/agent-observatory/turn-usage.jsonl`, and the
// Token page reads that file as the Factory Droid source. Ids, models and figures are invented.
const NOW = Date.parse("2026-12-15T12:00:00Z"), MINUTE = 60_000, DAY = 24 * 60 * MINUTE;
const iso = (at: number) => new Date(at).toISOString();
const turn = (turnId: string, agentId: string, at: number, inputTokens: number, cachedInputTokens: number, outputTokens: number, patch: Partial<DroidTurnUsage> = {}): DroidTurnUsage =>
  ({ turnId, agentId, provider: DROID_PROVIDER, model: "claude-sonnet-4-5", cwd: "/work/app", at, inputTokens, cachedInputTokens, outputTokens, ...patch });
const rows = async (file: string): Promise<DroidTurnUsage[]> => (await readFile(file, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line) as DroidTurnUsage);
async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "turn-usage-"));
  try { await run(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

test("a completed droid-native turn is recorded from the Agent read back after it; other turns and empty usage are not", () => {
  const ended = (patch: Record<string, unknown> = {}) => ({ agent: { id: "droid-agent", provider: DROID_PROVIDER, cwd: "/work/app" }, turnId: "turn-1", outcome: { kind: "completed" }, ...patch });
  const usage = { inputTokens: 1_200, cachedInputTokens: 30_000, outputTokens: 450, contextWindowUsedTokens: 31_000, contextWindowMaxTokens: 200_000 };
  assert.equal(isDroidTurn(ended()), true);
  assert.deepEqual(droidTurnUsage(ended(), { lastUsage: usage, model: "claude-sonnet-4-5", cwd: "/work/app-moved" }, NOW),
    turn("turn-1", "droid-agent", NOW, 1_200, 30_000, 450, { cwd: "/work/app-moved" }), "the read-back's model and working directory, the context window left out");
  assert.deepEqual(droidTurnUsage(ended(), { lastUsage: usage, model: null, runtimeInfo: { model: "gpt-6.1-sol" }, cwd: "" }, NOW),
    turn("turn-1", "droid-agent", NOW, 1_200, 30_000, 450, { model: "gpt-6.1-sol" }), "the runtime's model, the hook's working directory");
  assert.deepEqual(droidTurnUsage(ended(), { lastUsage: { inputTokens: -5, cachedInputTokens: Number.NaN, outputTokens: 7.9 } }, NOW),
    turn("turn-1", "droid-agent", NOW, 0, 0, 7, { model: null }), "counts are whole and never negative");
  // Not recorded: another provider, a turn that did not complete, a turn without an id; and no usage to read.
  for (const other of [ended({ agent: { id: "claude-agent", provider: "claude", cwd: "/work/app" } }), ended({ agent: { id: "acp-agent", provider: "droid", cwd: "/work/app" } }),
    ended({ outcome: { kind: "failed", error: { message: "boom" } } }), ended({ outcome: { kind: "canceled", reason: "interrupted" } }), ended({ turnId: null }), ended({ turnId: "  " })]) {
    assert.equal(isDroidTurn(other), false, JSON.stringify(other));
    assert.equal(droidTurnUsage(other, { lastUsage: usage }, NOW), null, JSON.stringify(other));
  }
  for (const readback of [null, undefined, {}, { lastUsage: null }, { lastUsage: {} }, { lastUsage: { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, contextWindowUsedTokens: 9 } }])
    assert.equal(droidTurnUsage(ended(), readback, NOW), null, JSON.stringify(readback));
});

test("a turn whose figures repeat the Agent's last recorded turn is a repeat; the same turn again is not", () => {
  const ledger = [turn("t1", "a", 1, 10, 20, 30), turn("t2", "a", 3, 11, 21, 31), turn("t3", "b", 4, 12, 22, 32), turn("t0", "a", 2, 12, 22, 32)];
  assert.equal(repeatsLastTurn(ledger, turn("t4", "a", 5, 11, 21, 31)), true, "the Agent's latest row (t2), not the file's last line");
  assert.equal(repeatsLastTurn(ledger, turn("t4", "a", 5, 10, 20, 30)), false, "an older turn's figures");
  assert.equal(repeatsLastTurn(ledger, turn("t4", "a", 5, 12, 22, 32)), false, "an earlier row's and another Agent's figures");
  assert.equal(repeatsLastTurn(ledger, turn("t4", "a", 5, 11, 21, 30)), false, "one count differs");
  assert.equal(repeatsLastTurn(ledger, turn("t2", "a", 5, 11, 21, 31)), false, "the same turn reported again replaces its row");
  assert.equal(repeatsLastTurn(ledger, turn("t9", "c", 5, 11, 21, 31)), false, "an Agent's first turn");
  assert.equal(repeatsLastTurn([], turn("t9", "c", 5, 11, 21, 31)), false);
  assert.equal(repeatsLastTurn([turn("t1", "a", 7, 1, 1, 1), turn("t2", "a", 7, 2, 2, 2)], turn("t3", "a", 8, 2, 2, 2)), true, "a tie in time goes to the later line");
});

test("the turn ledger appends turns, leaves out a repeat of the Agent's last figures across restarts, and replaces a turn reported again", () => withDirectory(async directory => {
  const file = join(directory, "plugin-data", DROID_TURN_FILE);
  let ledger = createTurnUsageLedger(file, () => NOW);
  assert.equal(ledger.file, file);
  assert.equal(await ledger.record(turn("t1", "a", NOW - 3 * MINUTE, 100, 1_000, 10)), "appended", "the directory and file are created");
  assert.equal(await ledger.record(turn("t2", "a", NOW - 2 * MINUTE, 100, 1_000, 10)), "repeat", "a turn that ended without new usage");
  assert.equal(await ledger.record(turn("t2", "b", NOW - 2 * MINUTE, 100, 1_000, 10)), "appended", "the same figures for another Agent");
  const first = await stat(file);
  if (process.platform !== "win32") { assert.equal(first.mode & 0o777, 0o600); assert.equal((await stat(join(directory, "plugin-data"))).mode & 0o777, 0o700); }
  // A restart: a new ledger on the same file still knows each Agent's last figures, from the file.
  ledger = createTurnUsageLedger(file, () => NOW);
  assert.equal(await ledger.record(turn("t3", "a", NOW - MINUTE, 100, 1_000, 10)), "repeat");
  assert.equal(await ledger.record(turn("t3", "a", NOW - MINUTE, 200, 2_000, 20)), "appended");
  assert.equal((await stat(file)).ino, first.ino, "appends keep the file");
  // The same turn reported again replaces its row (a rewrite: a new file in its place), never adding one.
  assert.equal(await ledger.record(turn("t3", "a", NOW, 250, 2_500, 25)), "rewritten");
  const rewritten = await stat(file);
  assert.notEqual(rewritten.ino, first.ino);
  if (process.platform !== "win32") assert.equal(rewritten.mode & 0o777, 0o600);
  assert.deepEqual((await rows(file)).map(row => [row.agentId, row.turnId, row.inputTokens, row.cachedInputTokens, row.outputTokens]),
    [["a", "t1", 100, 1_000, 10], ["b", "t2", 100, 1_000, 10], ["a", "t3", 250, 2_500, 25]]);
  assert.deepEqual(await rows(file), [turn("t1", "a", NOW - 3 * MINUTE, 100, 1_000, 10), turn("t2", "b", NOW - 2 * MINUTE, 100, 1_000, 10), turn("t3", "a", NOW, 250, 2_500, 25)]);
}));

test("the turn ledger keeps 60 days and drops malformed lines at its next write", () => withDirectory(async directory => {
  const file = join(directory, DROID_TURN_FILE), ledger = createTurnUsageLedger(file, () => NOW);
  await writeFile(file, [
    JSON.stringify(turn("expired", "a", NOW - TURN_USAGE_RETENTION_MS - 1, 1, 1, 1)),
    JSON.stringify(turn("kept", "a", NOW - TURN_USAGE_RETENTION_MS + MINUTE, 2, 2, 2)),
    "{not json", "[1,2]", "null", JSON.stringify({ turnId: "no-agent", at: NOW, inputTokens: 5 }), JSON.stringify({ ...turn("bad-time", "a", 0, 3, 3, 3), at: "yesterday" }), "",
  ].join("\n") + "\n");
  assert.equal(await ledger.record(turn("new", "a", NOW, 3, 3, 3)), "rewritten");
  assert.deepEqual((await rows(file)).map(row => row.turnId), ["kept", "new"]);
  assert.equal(await ledger.record(turn("next", "a", NOW, 4, 4, 4)), "appended", "a clean ledger is appended to");
  // A line torn by a crash mid-append is dropped by the next write, not glued to the line after it.
  await appendFile(file, "{\"turnId\":\"torn\",\"agentId\":\"a\"");
  assert.equal(await ledger.record(turn("after", "a", NOW, 5, 5, 5)), "rewritten");
  assert.deepEqual((await rows(file)).map(row => row.turnId), ["kept", "new", "next", "after"]);
  // A turn past the retention once recorded is dropped by the next write too.
  const later = createTurnUsageLedger(file, () => NOW + TURN_USAGE_RETENTION_MS);
  assert.equal(await later.record(turn("much-later", "a", NOW + TURN_USAGE_RETENTION_MS, 6, 6, 6)), "rewritten");
  assert.deepEqual((await rows(file)).map(row => row.turnId), ["new", "next", "after", "much-later"]);
}));

test("concurrent turn records run one at a time: none is lost, a replacement and a repeat land where they belong", () => withDirectory(async directory => {
  const file = join(directory, DROID_TURN_FILE), ledger = createTurnUsageLedger(file, () => NOW);
  const entries = Array.from({ length: 24 }, (_, index) => turn(`t${index}`, `agent-${index % 3}`, NOW - (40 - index) * 1000, 100 + index, 1_000, 10));
  // Sent together with the others: t5 reported again with new figures (a rewrite), then a turn of agent-2 repeating its last (t5's new figures).
  const results = await Promise.all([...entries.slice(0, 12), turn("t5", "agent-2", NOW - 20_000, 999, 9_999, 99), turn("t-repeat", "agent-2", NOW - 19_500, 999, 9_999, 99), ...entries.slice(12)]
    .map(entry => ledger.record(entry)));
  assert.deepEqual(results, [...Array(12).fill("appended"), "rewritten", "repeat", ...Array(12).fill("appended")]);
  const saved = await rows(file);
  assert.deepEqual(saved.map(row => row.turnId), entries.map(entry => entry.turnId), "every turn once, in the order sent");
  assert.deepEqual(saved.find(row => row.turnId === "t5"), turn("t5", "agent-2", NOW - 20_000, 999, 9_999, 99));
}));

test("an unreadable turn ledger is not written to", async t => withDirectory(async directory => {
  const warnings: string[] = [];
  t.mock.method(console, "warn", (message: string) => { warnings.push(message); });
  // A directory where the file should be: the read fails (EISDIR), and without its rows a repeat cannot be told apart.
  const file = join(directory, DROID_TURN_FILE);
  await mkdir(file);
  const ledger = createTurnUsageLedger(file, () => NOW);
  assert.equal(await ledger.record(turn("t1", "a", NOW, 1, 1, 1)), "failed");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /^agent-observatory: turn usage write failed \([A-Z_]+\)$/);
  // The queue goes on after a failure.
  await rm(file, { recursive: true });
  assert.equal(await ledger.record(turn("t1", "a", NOW, 1, 1, 1)), "appended");
}));

test("parseDroidTurns: one call per Agent and turn, the last line's figures; rows without usage, ids or a valid time are skipped", () => {
  const path = join("/srv/paseo/plugin-data/agent-observatory", DROID_TURN_FILE);
  const file: LogFile = { path, root: 0, source: "droid", parentSession: null, dev: 1, ino: 1, size: 0, mtime: 0, offset: 0, partialBytes: 0, state: initialParser(path, null, "droid"), imported: false };
  const content = [
    turn("t1", "a", NOW - 5 * MINUTE, 10, 20, 30),
    turn("t1", "a", NOW - 4 * MINUTE, 11, 21, 31, { model: "gpt-6.1-sol", cwd: "/work/other" }),
    turn("t1", "b", NOW - 3 * MINUTE, 1, 2, 3),
    turn("zero", "a", NOW - 2 * MINUTE, 0, 0, 0),
    { ...turn("bad-time", "a", 0, 1, 1, 1), at: "not a date" }, turn("negative-time", "a", -5, 1, 1, 1), { ...turn("no-time", "a", 0, 1, 1, 1), at: null },
    turn("no-agent", "", NOW, 1, 1, 1), turn("", "a", NOW, 1, 1, 1), "garbage", "[]",
    { turnId: "iso-time", agentId: "c", at: iso(NOW - MINUTE), inputTokens: 7, cachedInputTokens: -3, outputTokens: 1.5 },
  ].map(row => typeof row === "string" ? row : JSON.stringify(row)).join("\n");
  const calls: LedgerCall[] = [];
  assert.equal(parseDroidTurns(content, file, candidate => { calls.push({ ...candidate.call }); }), true);
  assert.deepEqual(calls.map(call => [call.sessionId, call.at, call.input, call.cacheWrite, call.cacheRead, call.output, call.reasoning, call.model, call.cwd, call.start, call.calls, call.subagent, call.source]), [
    ["a", NOW - 4 * MINUTE, 11, 0, 21, 31, 0, "gpt-6.1-sol", "/work/other", null, 1, false, "droid"],
    ["b", NOW - 3 * MINUTE, 1, 0, 2, 3, 0, "claude-sonnet-4-5", "/work/app", null, 1, false, "droid"],
    ["c", NOW - MINUTE, 7, 0, 0, 1, 0, null, "", null, 1, false, "droid"],
  ]);
  assert.equal(new Set(calls.map(call => call.key)).size, 3, "the same turn id under two Agents is two calls");
  assert.equal(WHOLE_TURN_SOURCES.droid, true, "a Droid record is a whole turn, with no response time");
});

test("Factory Droid: droid-native and an ACP provider running droid are the droid source, with no directory of their own", async () => {
  assert.equal(DROID_PROVIDER, "droid-native");
  assert.equal(providerSource("droid-native", {}), "droid");
  assert.equal(providerSource("droid-team", { extends: "droid-native" }), "droid");
  assert.equal(providerSource("droid-acp", { extends: "acp", command: ["droid", "exec", "--output-format", "acp"] }), "droid");
  assert.equal(providerSource("droid-acp", { extends: "acp", command: ["/opt/factory/bin/droid", "exec"] }), "droid");
  assert.equal(providerSource("droid-acp", { extends: "acp", command: ["env", "FACTORY_LOG=0", "droid.cmd", "exec"] }), "droid");
  for (const command of [["android-studio"], ["droidx"], ["my-droid"]]) assert.equal(providerSource("other", { extends: "acp", command }), null, command[0]);
  assert.equal(providerSource("droid-native", { extends: "claude" }), "claude", "what a provider extends names it first");
  assert.deepEqual(await providerRoots({ "droid-native": {}, "droid-acp": { extends: "acp", command: ["droid", "exec"], env: { HOME: "/srv/other" } } },
    { home: "/home/user", env: {}, readText: async () => null }), []);
  // The turn ledger is in the observatory's data directory, under PASEO_HOME.
  const droid = (env: Record<string, string>) => defaultRoots({ home: "/home/user", env }).filter(root => root.source === "droid").map(root => root.path);
  assert.deepEqual(droid({}), ["/home/user/.paseo/plugin-data/agent-observatory"]);
  assert.deepEqual(droid({ PASEO_HOME: "/srv/paseo" }), ["/srv/paseo/plugin-data/agent-observatory"]);
  assert.deepEqual(droid({ PASEO_HOME: "~/paseo-work" }), ["/home/user/paseo-work/plugin-data/agent-observatory"]);
});

test("a droid-native Agent's token session is its own id: its persistence holds the plugin's timeline, not a log's session", async () => {
  const persistence = { provider: DROID_PROVIDER, sessionId: `plugin:${JSON.stringify({ version: 1, data: { nativeSessionId: "native-session", cwd: "/work/app", items: [] } })}` };
  let configReads = 0;
  const paseo = { config: { get: async () => { configReads++; return { config: { providers: {} } }; } } } as unknown as PaseoApi;
  const sessions = new TokenSessions({ now: () => NOW });
  assert.equal(await sessions.resolve(DROID_PROVIDER, persistence, paseo, "droid-agent"), "droid-agent");
  assert.equal(await sessions.resolve(DROID_PROVIDER, persistence, paseo), null, "no Agent id, no session");
  assert.equal(await sessions.resolve(DROID_PROVIDER, persistence, paseo, "  "), null);
  assert.equal(configReads, 0, "nothing to look up in the daemon's providers");
  assert.equal(await sessions.resolve("claude", { sessionId: "claude-session" }, paseo, "claude-agent"), "claude-session", "other providers keep their log's session id");
});

test("Factory Droid on the Token page: the ledger under PASEO_HOME is read alone, a rewrite counts nothing twice, and a droid-native Agent gets its provider and session rows", async () => {
  const home = await mkdtemp(join(tmpdir(), "tokens-droid-")), paseoHome = join(home, "paseo-home");
  const [root] = defaultRoots({ home, env: { PASEO_HOME: paseoHome } }).filter(entry => entry.source === "droid");
  assert.equal(root!.path, join(paseoHome, "plugin-data", "agent-observatory"));
  const file = join(root!.path, DROID_TURN_FILE), ledger = createTurnUsageLedger(file, () => NOW);
  // The rest of the data directory is never read, a file of the same name below it included (an analysis report's folder).
  await mkdir(join(root!.path, "insight-reports", "report-1"), { recursive: true });
  await writeFile(join(root!.path, "insight-reports", "report-1", DROID_TURN_FILE), JSON.stringify(turn("decoy", "ghost", NOW - MINUTE, 9_000_000, 0, 9_000_000)) + "\n");
  await writeFile(join(root!.path, "telemetry.json"), "{}");
  const persistence = { provider: DROID_PROVIDER, sessionId: `plugin:${JSON.stringify({ version: 1, data: { nativeSessionId: "native-session", cwd: "/work/app", items: [] } })}` };
  const agent = { id: "droid-agent", cwd: "/work/app", createdAt: iso(NOW - DAY), provider: DROID_PROVIDER, status: "idle", title: "Droid agent", persistence };
  const host = { config: { get: async () => ({ config: { providers: {} } }) }, agents: { list: async () => ({ entries: [{ agent }], pageInfo: { hasMore: false } }) } } as unknown as PaseoApi;
  assert.equal(await ledger.record(turn("t1", "droid-agent", NOW - 30 * MINUTE, 1_000, 20_000, 300)), "appended");
  assert.equal(await ledger.record(turn("t2", "droid-agent", NOW - 20 * MINUTE, 2_000, 40_000, 600, { model: "gpt-6.1-sol" })), "appended");
  // An Agent since deleted: its turns stay, in the Factory Droid row.
  assert.equal(await ledger.record(turn("o1", "gone-agent", NOW - 10 * MINUTE, 100, 0, 50, { cwd: "/work/old" })), "appended");
  const read = async (store: TokenStore) => tokenSnapshotSchema.parse(await store.read({ range: "7d", utcOffsetMinutes: 0 }, host));
  let store = new TokenStore({ directory: root!.path, roots: [root!], now: () => NOW, poll: false });
  try {
    await store.ready;
    let snap = await read(store);
    assert.deepEqual([snap.totals.calls, snap.totals.input, snap.totals.cacheRead, snap.totals.output, snap.totals.cacheWrite], [3, 3_100, 60_000, 950, 0]);
    assert.deepEqual(snap.sources.map(row => [row.key, row.label, row.calls, row.sessions]), [["droid", "Factory Droid", 3, 2]]);
    assert.deepEqual(snap.providers?.map(row => [row.key, row.label, row.calls, row.sessions]), [["droid-native", "droid-native", 2, 1], ["droid", "Factory Droid", 1, 1]],
      "the Agent's turns land in its provider's row; the deleted Agent's in the harness's");
    assert.deepEqual(snap.providers?.[0]?.models.map(model => [model.key, model.calls, model.input, model.cacheRead, model.output]),
      [["gpt-6.1-sol", 1, 2_000, 40_000, 600], ["claude-sonnet-4-5", 1, 1_000, 20_000, 300]]);
    assert.deepEqual(snap.sessions.map(row => [row.sessionId, row.source, row.agentId, row.title, row.calls]),
      [["droid-agent", "droid", "droid-agent", "Droid agent", 2], ["gone-agent", "droid", null, null, 1]], "the session row opens the Agent");
    assert.equal(snap.paseoShare?.toFixed(4), (63_900 / 64_050).toFixed(4), "the Paseo share counts the Agent's turns");

    // A rewrite (the same turn reported again) puts a new file in place; read whole again, it counts only what is new.
    const before = await stat(file);
    assert.equal(await ledger.record(turn("t2", "droid-agent", NOW - 20 * MINUTE, 2_000, 40_000, 600, { model: "gpt-6.1-sol" })), "rewritten");
    assert.equal(await ledger.record(turn("t3", "droid-agent", NOW - 5 * MINUTE, 500, 10_000, 100)), "appended");
    assert.notEqual((await stat(file)).ino, before.ino);
    await store.poll(true);
    snap = await read(store);
    assert.deepEqual([snap.totals.calls, snap.totals.input, snap.totals.cacheRead, snap.totals.output], [4, 3_600, 70_000, 1_050]);
    assert.deepEqual(snap.providers?.map(row => [row.key, row.calls]), [["droid-native", 3], ["droid", 1]]);
    // A plain append is read again whole: still nothing twice.
    assert.equal(await ledger.record(turn("t4", "droid-agent", NOW - 4 * MINUTE, 1, 1, 1)), "appended");
    await store.poll(true);
    assert.equal((await read(store)).totals.calls, 5);

    // A restart reads nothing again.
    await store.close();
    store = new TokenStore({ directory: root!.path, roots: [root!], now: () => NOW, poll: false });
    await store.ready;
    snap = await read(store);
    assert.deepEqual([snap.totals.calls, snap.totals.input], [5, 3_601]);
    assert.equal(store.ingester.diagnostics.bytesRead, 0);
  } finally {
    await store.close();
    await rm(home, { recursive: true, force: true });
  }
});

test("the ingester lists only the turn ledger at the top of the observatory's data directory", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tokens-droid-scan-")), calls = new Map<string, LedgerCall>();
  const ingester = new TokenIngester({ roots: [{ source: "droid", path: directory }], now: () => NOW, onCall: call => { calls.set(call.key, call); } });
  try {
    await mkdir(join(directory, "nested"), { recursive: true });
    await writeFile(join(directory, "nested", DROID_TURN_FILE), JSON.stringify(turn("nested", "a", NOW - MINUTE, 5, 5, 5)) + "\n");
    await writeFile(join(directory, "other.jsonl"), JSON.stringify(turn("other", "a", NOW - MINUTE, 5, 5, 5)) + "\n");
    await writeFile(join(directory, DROID_TURN_FILE), JSON.stringify(turn("top", "a", NOW - MINUTE, 1, 2, 3)) + "\n");
    await ingester.backfillAll();
    assert.deepEqual([...ingester.files.keys()], [join(directory, DROID_TURN_FILE)]);
    assert.deepEqual([...calls.values()].map(call => [call.sessionId, call.input, call.cacheRead, call.output]), [["a", 1, 2, 3]]);
    assert.equal(ingester.roots[0]!.files, 1);
  } finally { await ingester.close(); await rm(directory, { recursive: true, force: true }); }
});

test("StatsDirectory gives a droid-native Agent its own id as the session the Token page matches", async () => {
  const persistence = { provider: DROID_PROVIDER, sessionId: `plugin:${JSON.stringify({ version: 1, data: { nativeSessionId: "native-session", cwd: "/work/app", items: [] } })}` };
  const entries = [
    { agent: { id: "droid-agent", cwd: "/work/app", createdAt: iso(NOW - DAY), provider: DROID_PROVIDER, status: "idle", title: null, persistence } },
    { agent: { id: "claude-agent", cwd: "/work/app", createdAt: iso(NOW - DAY), provider: "claude", status: "idle", title: null, persistence: { provider: "claude", sessionId: "claude-session" } } },
  ];
  const host = { config: { get: async () => ({ config: { providers: {} } }) }, agents: { list: async () => ({ entries, pageInfo: { hasMore: false } }) } } as unknown as PaseoApi;
  const directory = new StatsDirectory(() => NOW);
  await directory.refresh(host);
  assert.deepEqual(directory.agents.map(agent => [agent.id, agent.sessionId]), [["droid-agent", "droid-agent"], ["claude-agent", "claude-session"]]);
});
