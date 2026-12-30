import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { getBackground } from "../shared/background";
import { getCacheClock } from "../shared/alerts";
import { getAnalytics, type AnalyticsSnapshot } from "../shared/analytics";
import { getDigest } from "../shared/digest";
import { getRecaps, recapSettings, RECAP_DEFAULTS, type RecapList } from "../shared/recap";
import { getAgentResult } from "../shared/results";
import { getStats, type StatsSnapshot } from "../shared/stats";
import { getTelemetry, type TelemetrySnapshot } from "../shared/telemetry";
import { getTokenLive, getTokens, type TokenLive, type TokenSnapshot } from "../shared/tokens";
import { pluginHost, sessionsDaemon } from "./caller-host";

// The whole server entry on a fake Paseo 0.23 with two projects, an archived and a deleted session and a run outside Paseo: whoever asks
// for statistics gets what their own sessions add up to.
const home = mkdtempSync(join(tmpdir(), "obs-stats-access-")), paseoHome = join(home, ".paseo"), data = join(paseoHome, "plugin-data", "agent-observatory");
Object.assign(process.env, { HOME: home, PASEO_HOME: paseoHome, XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"), XDG_CACHE_HOME: join(home, "cache") });
for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME"]) delete process.env[name];
after(() => rmSync(home, { recursive: true, force: true }));

const at = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();
const FOLDER: Record<string, string> = { one: "/work/alpha", archived: "/work/alpha", two: "/work/beta", gone: "/work/beta" }, SESSIONS = Object.keys(FOLDER);
const session = (id: string, patch: Record<string, unknown> = {}) => ({ id, title: `title-${id}`, provider: "clo", model: `model-${id}`, cwd: FOLDER[id] ?? `/work/${id}`, labels: {}, status: "idle", workspaceId: `ws-${id}`, createdAt: at(-600), updatedAt: at(-1), lastUserMessageAt: at(-30),
  persistence: { sessionId: `log-${id}` }, lastUsage: { inputTokens: 5, outputTokens: 1 }, requiresAttention: true, attentionReason: "finished", attentionTimestamp: at(-1), pendingPermissions: [], ...patch });
/** Turns and logged tokens tell whose a number is: 1 and 10 for `one`, 2 and 200 for `two`, and so on. */
const TURNS: Record<string, number> = { one: 1, two: 2, archived: 4, gone: 8 }, INPUT: Record<string, number> = { one: 10, two: 200, archived: 3000, gone: 40_000, cli: 500_000 };
const zone = { utcOffsetMinutes: 0, timeZone: "UTC" }, week = { range: "7d", ...zone } as const;

const logOf = (id: string) => { const cwd = FOLDER[id] ?? "/work/cli-secret"; return { cwd, file: join(home, ".claude", "projects", cwd.replace(/\//g, "-"), `log-${id}.jsonl`) }; };
/** One more call in a session's log. */
const log = (id: string, key: string, input: number) => appendFileSync(logOf(id).file, JSON.stringify({ type: "assistant", sessionId: `log-${id}`, cwd: logOf(id).cwd, timestamp: at(-1), uuid: `u-${key}`, requestId: `r-${key}`, message: { id: `m-${key}`, role: "assistant", model: `model-${id}`, content: [], usage: { input_tokens: input, output_tokens: 0 } } }) + "\n");
function logs(): void {
  for (const [id, input] of Object.entries(INPUT)) {
    const { cwd, file } = logOf(id), stamp = at(-20);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, [{ type: "user", sessionId: `log-${id}`, cwd, timestamp: stamp, uuid: `q-${id}`, parentUuid: null, message: { role: "user", content: "go" } },
      { type: "assistant", sessionId: `log-${id}`, cwd, timestamp: stamp, uuid: `u-${id}`, parentUuid: `q-${id}`, requestId: `r-${id}`,
        message: { id: `m-${id}`, role: "assistant", model: `model-${id}`, content: [], usage: { input_tokens: input, output_tokens: 0, cache_creation_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 1 } } } }].map(line => JSON.stringify(line)).join("\n") + "\n");
  }
}
type Caller = { sessionId?: string; hidden?: readonly string[]; root?: boolean; used?: string[] };
const OWNER: Caller = { sessionId: "owner" }, ALPHA: Caller = { sessionId: "alpha", hidden: ["two"] }, BETA: Caller = { sessionId: "beta", hidden: ["one", "archived"] }, NOTHING: Caller = { sessionId: "nothing", hidden: ["one", "two", "archived"] };

/** The plugin after those turns; `older`: a host with one client. `call` answers as the app would get it, `asPlugin` as a call on the plugin's own client. */
async function world(options: { older?: boolean; daemon?: ReturnType<typeof sessionsDaemon>; /** Nobody asked for anything yet. */ unread?: boolean; /** Stands in the way of the plugin's own session lists. */ lists?: (options: { filter?: { includeArchived?: boolean; labels?: object } }) => Promise<void> } = {}) {
  rmSync(data, { recursive: true, force: true }); logs(); mkdirSync(data, { recursive: true, mode: 0o700 });
  mkdirSync(paseoHome, { recursive: true }); writeFileSync(join(paseoHome, "config.json"), JSON.stringify({ agents: { providers: { clo: { extends: "claude" } } } }));
  writeFileSync(join(data, "recaps.json"), JSON.stringify({ version: 1, recaps: ["one", "two"].map(agentId => ({ agentId, summary: `recap-${agentId}`, next: null, reply: null, at: at(-5), roundAt: null, endedAt: null, stale: false, runner: null })) }));
  const daemon = options.daemon ?? sessionsDaemon(session("one"), session("two"), session("archived", { archivedAt: at(-2) }));
  const { default: contribute } = await import("../index.server");
  const { lists } = options, own = (lists ? { ...daemon.paseo, agents: { ...daemon.paseo.agents, list: async (query: never) => { await lists(query); return daemon.paseo.agents.list(query); } } } : daemon.paseo) as typeof daemon.paseo;
  const host = pluginHost(options.older ? undefined : own);
  Object.assign(host.server, { registerSettings: ({ id }: { id: string }) => ({ read: async () => id === recapSettings.id ? { status: "ready", values: { ...RECAP_DEFAULTS, enabled: true } } : { status: "missing" }, subscribe: () => () => {} }) });
  const stop = contribute(host.server) as () => Promise<void>;
  // The board counts hooks from its first moment on; its own are registered a little later.
  await until(() => (host.hooks.get("agent.turn_started")?.length ?? 0) > 0, 5_000); await new Promise(resolve => setTimeout(resolve, 60));
  const hook = async (name: string, event: object) => { for (const handler of host.hooks.get(name) ?? []) await handler(event as never, { paseo: own }); };
  const turn = async (id: string, turnId: string, count = 1) => {
    const agent = { ...session(id), projectId: FOLDER[id], projectName: FOLDER[id]?.slice(6) ?? id, projectRootPath: FOLDER[id] ?? null };
    await hook("agent.turn_started", { agent, turnId });
    const timeline = [{ type: "user_message", messageId: `u-${turnId}`, text: "go" }, ...Array.from({ length: count }, (_, n) => ({ type: "tool_call", callId: `c-${turnId}-${n}`, name: `tool-${id}`, status: "completed", error: null, detail: { type: "shell", command: "ls" } })), { type: "assistant_message", messageId: `a-${turnId}`, text: "Shall I go on?" }];
    await hook("agent.turn_ended", { agent, turnId, outcome: { kind: "completed" }, timeline });
  };
  for (const id of SESSIONS) for (let n = 0; n < TURNS[id]!; n++) await turn(id, `${id}-${n}`);
  await new Promise(resolve => setTimeout(resolve, 60));
  const call = <T>(contract: { name: string }, input: unknown = {}, caller: Caller = OWNER) => host.call<T>(contract, input, daemon.paseo, caller);
  const stats = (caller?: Caller) => call<StatsSnapshot & { revision: string }>(getStats, week, caller), analytics = (caller?: Caller, input: object = zone) => call<AnalyticsSnapshot & { mode: string; revision: string }>(getAnalytics, input, caller);
  const telemetry = (caller?: Caller, input: object = {}) => call<TelemetrySnapshot & { mode: string; revision: string }>(getTelemetry, input, caller), tokens = (caller?: Caller, range = "7d") => call<TokenSnapshot & { revision: string }>(getTokens, { ...week, range }, caller);
  const live = (caller?: Caller) => call<TokenLive>(getTokenLive, { windowMinutes: 30, detail: "full", ...zone }, caller), recaps = async (caller?: Caller) => (await call<RecapList>(getRecaps, {}, caller)).recaps.flatMap(recap => recap.summary ?? []).sort();
  if (!options.unread) await until(async () => (await tokens()).coverage.backfill.done, 5_000);
  return { daemon, own, host, call, turn, hook, stats, analytics, telemetry, tokens, live, recaps, stop };
}
async function until(check: () => boolean | Promise<boolean>, ms: number) { const end = Date.now() + ms; while (Date.now() < end) { if (await check()) return true; await new Promise(resolve => setTimeout(resolve, 25)); } return false; }
const sum = <T>(rows: readonly T[], value: (row: T) => number) => rows.reduce((total, row) => total + value(row), 0);
type World = Awaited<ReturnType<typeof world>>;
/** What one caller is told, as numbers and names, from all five statistics answers. */
async function told({ stats, analytics, telemetry, tokens, live }: World, caller?: Caller) {
  const [board, observed, state, ledger, now] = [await stats(caller), await analytics(caller), await telemetry(caller), await tokens(caller), await live(caller)];
  const text = JSON.stringify([board, observed, state, ledger, now]), names = [...SESSIONS, "cli"].filter(id => new RegExp(`title-${id}|model-${id}\\b|log-${id}\\b|tool-${id}|"${id}"`).test(text));
  return { names, folders: ["alpha", "beta", "cli-secret"].filter(name => text.includes(name)), sessions: board.totals.sessions, turns: board.totals.turns, tools: board.totals.toolCalls, projectTurns: sum(board.projects, row => row.turns), modelTurns: sum(board.models, row => row.turns),
    perDay: sum(board.daily, row => row.turns), hoursOfWeek: sum(board.punchcard.turns, value => value), busiest: board.records.busiestSession?.agentId ?? null, longest: board.records.longestTurn?.agentId ?? null, open: board.live.open,
    observed: sum(observed.days, day => day.completed), observedAgents: observed.agents.length, summaries: state.agents.length, events: sum(state.events, event => Number(event.type === "turn_completed")),
    input: ledger.totals.input, inputByModel: sum(ledger.models, row => row.input), inputByProject: sum(ledger.projects, row => row.input), inputByProvider: sum(ledger.providers ?? [], row => row.input), inputByDay: sum(ledger.daily, row => row.input), inputByHour: sum(ledger.hours, value => value), topSessions: ledger.sessions.length, allTime: ledger.allTime.input,
    calls: sum(now.calls, value => value), today: now.today.total, rows: now.agents.length };
}
const numbers = (sessions: readonly string[], listed = sessions.filter(id => id !== "gone" && id !== "cli")) => {
  const turns = sum(sessions, id => TURNS[id] ?? 0), input = sum(sessions, id => INPUT[id]!), known = sessions.filter(id => id !== "cli").length;
  return { sessions: listed.length, turns, tools: turns, projectTurns: turns, modelTurns: turns, perDay: turns, hoursOfWeek: turns, open: listed.filter(id => id !== "archived").length, observed: turns, observedAgents: known, summaries: known, events: turns,
    input, inputByModel: input, inputByProject: input, inputByProvider: input, inputByDay: input, inputByHour: input, topSessions: sessions.length, allTime: input, calls: sessions.length, today: input, rows: sessions.length };
};

test("every caller's statistics are counted from the sessions they may see, whoever asked right before", async () => {
  const plugin = await world();
  try {
    const expected = new Map<Caller, object>([
      [OWNER, { ...numbers([...SESSIONS, "cli"]), names: [...SESSIONS, "cli"], folders: ["alpha", "beta", "cli-secret"], busiest: "gone" }],
      // An archived session counts while the caller's own list has it; a deleted one and the run outside Paseo are nobody's but the owner's.
      [ALPHA, { ...numbers(["one", "archived"]), names: ["one", "archived"], folders: ["alpha"], busiest: "archived" }],
      [BETA, { ...numbers(["two"]), names: ["two"], folders: ["beta"], busiest: "two" }],
      [NOTHING, { ...numbers([]), names: [], folders: [], busiest: null }],
    ]);
    for (const caller of [ALPHA, BETA, OWNER, NOTHING, BETA, ALPHA, OWNER]) {
      const { longest, ...seen } = await told(plugin, caller);
      assert.deepEqual(seen, expected.get(caller), `${caller.sessionId}`);
      assert.ok(longest === null || (seen.names as string[]).includes(longest), `longest turn: ${longest}`);
    }
    // At once, on the same answers.
    const together = await Promise.all([ALPHA, BETA, OWNER, ALPHA].map(async caller => (await plugin.stats(caller)).totals.turns));
    assert.deepEqual(together, [5, 2, 15, 5]);
  } finally { await plugin.stop(); }
});

/** An answer without what only the clock moves between two reads. */
const CLOCK = new Set(["generatedAt", "coveredMs", "coverageIntervals"]), still = (value: object) => JSON.parse(JSON.stringify(value, (key, item: unknown) => CLOCK.has(key) ? undefined : item)) as object;

test("a caller who may see everything gets what a call on the plugin's own client gets, to the letter", async () => {
  const plugin = await world(), own = <T>(contract: { name: string }, input: unknown) => plugin.host.raw<T>(contract, input, plugin.own);
  try {
    await plugin.stats();
    for (const [contract, input] of [[getStats, week], [getStats, { ...week, range: "90d" }], [getAnalytics, zone], [getAnalytics, { ...zone, projectId: "/work/beta" }], [getTelemetry, {}], [getTokens, week], [getTokens, { ...week, range: "90d" }], [getRecaps, {}]] as const) {
      const theirs = await plugin.call<Record<string, unknown>>(contract, input), plain = await own<Record<string, unknown>>(contract, input);
      assert.deepEqual(still(theirs), still(plain), contract.name);
      // Its revision answers the next poll in a few bytes, as ever.
      assert.equal((await plugin.call<{ mode: string }>(contract, { ...input, revision: theirs.revision })).mode, "unchanged", contract.name);
    }
  } finally { await plugin.stop(); }
});

test("a limited caller asking first leaves nobody's statistics short, and drops no recap", async () => {
  const plugin = await world({ unread: true });
  try {
    // Any read that wants the shared walk may be the first.
    await plugin.call(getBackground, {}, BETA);
    assert.equal((await plugin.stats(BETA)).totals.sessions, 1);
    assert.deepEqual(await plugin.recaps(BETA), ["recap-two"]);
    assert.equal((await plugin.stats()).totals.sessions, 3);
    assert.deepEqual(await plugin.recaps(), ["recap-one", "recap-two"], "the walk of a caller who cannot see it is no sign that a session is gone");
    assert.deepEqual(await plugin.recaps(NOTHING), []);
  } finally { await plugin.stop(); }
});

test("a caller whose own client cannot be asked gets an error, not zeros", async () => {
  const plugin = await world(), refused = { ...plugin.daemon.paseo, agents: { ...plugin.daemon.paseo.agents, list: async () => { throw new Error("Session is not authorized for fetch_agents_request"); } } };
  try {
    for (const [contract, input] of [[getStats, week], [getAnalytics, zone], [getTelemetry, {}], [getTokens, week], [getTokenLive, { windowMinutes: 30, detail: "full", ...zone }], [getRecaps, {}]] as const)
      await assert.rejects(plugin.host.call(contract, input, refused, { sessionId: "blind" }), /not authorized/, contract.name);
    assert.equal((await plugin.stats({ sessionId: "blind" })).totals.sessions, 3, "a failure is not kept");
  } finally { await plugin.stop(); }
});

const within = <T>(work: Promise<T>, ms = 2_000): Promise<T> => Promise.race([work, new Promise<never>((_, reject) => { setTimeout(() => reject(new Error("no answer in time")), ms).unref(); })]);
for (const way of ["fails", "hangs"] as const) test(`while the shared walk over the archive ${way}, everyone gets what does not need it, as before`, async () => {
  const plugin = await world({ unread: true, lists: async options => { if (options.filter?.includeArchived) await (way === "fails" ? Promise.reject(new Error("too slow")) : new Promise(() => {})); } });
  const plain = [[getTelemetry, {}], [getAnalytics, zone], [getRecaps, {}]] as const, walked = [[getStats, week], [getTokens, week]] as const;
  try {
    // Started, and failed or still under way.
    void plugin.call(getStats, week).catch(() => {}); await new Promise(resolve => setTimeout(resolve, 60));
    for (const [contract, input] of [...plain, ...(way === "fails" ? walked : [])]) assert.deepEqual(still(await within(plugin.call<object>(contract, input))), still(await within(plugin.host.raw<object>(contract, input, plugin.own))), contract.name);
    assert.equal((await within(plugin.telemetry())).agents.length, 4); assert.deepEqual(await within(plugin.recaps()), ["recap-one", "recap-two"]);
    await within(plugin.live());
    const theirs = [await within(plugin.telemetry(ALPHA)), await within(plugin.analytics(ALPHA))];
    assert.deepEqual(theirs.map(answer => answer.agents.map(agent => agent.agentId).sort()), [["archived", "one"], ["archived", "one"]]); assert.deepEqual(await within(plugin.recaps(ALPHA)), ["recap-one"]);
    // Which logs are theirs only the walk can tell: an error rather than nothing used.
    if (way === "fails") for (const [contract, input] of [...walked, [getTokenLive, { windowMinutes: 30, detail: "full", ...zone }]] as const) await assert.rejects(within(plugin.call(contract, input, ALPHA)), /timed out|超时/, contract.name);
  } finally { await plugin.stop(); }
});

for (const [name, contract, input] of [["telemetry", getTelemetry, {}], ["the live view", getTokenLive, { windowMinutes: 30, detail: "full", ...zone }]] as const) test(`${name} asks for the quick lists before the walk over the archive, which keeps the host busy`, async () => {
  const order: string[] = [], plugin = await world({ unread: true, lists: async options => {
    // The plugin also looks for helpers of its own that a restart left behind.
    if (!options.filter?.labels) order.push(options.filter?.includeArchived ? "walk" : "open"); } });
  try { await plugin.call(contract, input); await until(() => order.includes("walk"), 1_000); assert.deepEqual(order.slice(0, 2), ["open", "walk"]); } finally { await plugin.stop(); }
});

test("right after a start a limited caller's live view waits for the first walk, as it tells whose the logs are", async () => {
  const plugin = await world({ unread: true, lists: async options => { if (options.filter?.includeArchived) await new Promise(resolve => setTimeout(resolve, 150)); } });
  try { assert.deepEqual((await plugin.live(ALPHA)).agents.map(row => row.agentId).filter(id => id === "two" || id === null), []); } finally { await plugin.stop(); }
});

test("the plugin's own list of open sessions failing is an error for everyone, and is asked for again at the next poll", async () => {
  let broken = true; const plugin = await world({ unread: true, lists: async options => { if (broken && !options.filter?.includeArchived) throw new Error("daemon busy"); } });
  try {
    for (const caller of [OWNER, ALPHA]) for (const [contract, input] of [[getTelemetry, {}], [getAnalytics, zone], [getStats, week], [getRecaps, {}]] as const) await assert.rejects(within(plugin.call(contract, input, caller)), /daemon busy/, contract.name);
    broken = false;
    assert.equal((await plugin.telemetry()).agents.length, 4); assert.equal((await plugin.telemetry(ALPHA)).agents.length, 2);
  } finally { await plugin.stop(); }
});

test("what cannot be told per session is left out for a limited caller, not shown as others'", async () => {
  const plugin = await world();
  try {
    const [board, all] = [await plugin.stats(ALPHA), await plugin.stats()];
    assert.ok(all.tools.length > 0 && all.records.peakParallel, "the owner has them");
    assert.deepEqual([board.tools, board.toolKinds, board.records.peakParallel, board.totals.busyMs, board.totals.peakParallel, sum(board.models, row => row.busyMs + row.peakParallel)], [[], [], null, 0, 0, 0]);
    const observed = await plugin.analytics(ALPHA), everything = await plugin.analytics();
    assert.equal(everything.hours.length > 0, true); assert.deepEqual(observed.hours, []);
    assert.ok(observed.hourlyFrom! > at(86_400 * 365), "no hour reads as a quiet one");
    assert.ok(Date.parse(observed.updatedAt) < Date.parse(everything.updatedAt), "nor when another project was last seen");
    const hidden = await plugin.analytics(ALPHA, { ...zone, projectId: "/work/beta" });
    assert.deepEqual([hidden.agents, hidden.days, hidden.usage], [[], [], []]);
    const ledger = await plugin.tokens(ALPHA, "90d");
    assert.deepEqual(ledger.coverage.roots, []); assert.equal(ledger.coverage.backfill.files, 0); assert.equal(ledger.coverage.backfill.done, true); assert.equal(ledger.previous.input, 0);
    assert.deepEqual([ledger.records.fastest, ledger.records.biggest, ledger.speed.p50], [null, null, null]); assert.equal(ledger.paseoShare, 1);
  } finally { await plugin.stop(); }
});

test("a limited caller's revisions move with their own sessions only", async () => {
  const plugin = await world(), polls = async (revisions: Record<string, string>) => Object.fromEntries(await Promise.all(([["telemetry", getTelemetry, {}], ["analytics", getAnalytics, zone], ["stats", getStats, week], ["tokens", getTokens, week]] as const).map(async ([name, contract, input]) => {
    const answer = await plugin.call<{ mode: string; revision: string }>(contract, { ...input, ...(revisions[name] ? { revision: revisions[name] } : {}) }, ALPHA); return [name, answer] as const; })));
  try {
    const first = await polls({}), kept = Object.fromEntries(Object.entries(first).map(([name, answer]) => [name, answer.revision]));
    await plugin.turn("two", "two-again"); log("two", "again", 7);
    assert.ok(await until(async () => (await plugin.tokens()).totals.input === numbers([...SESSIONS, "cli"]).input + 7, 8_000), "the other project's log is read on");
    assert.deepEqual(Object.values(await polls(kept)).map(answer => answer.mode), ["unchanged", "unchanged", "unchanged", "unchanged"], "another project's turn is none of theirs");
    await plugin.turn("one", "one-again"); await new Promise(resolve => setTimeout(resolve, 60));
    const next = await polls(kept);
    assert.deepEqual([next.telemetry.mode, next.analytics.mode, next.stats.mode], ["full", "full", "full"]);
    assert.equal((await plugin.stats(ALPHA)).totals.turns, 6);
  } finally { await plugin.stop(); }
});

test("an answer read for one caller is not another's: digests under way, results kept a moment, cache clocks", async () => {
  const plugin = await world();
  try {
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; }), ref = plugin.daemon.paseo.agents.ref;
    plugin.daemon.paseo.agents.ref = ((id: string) => { const handle = ref(id); return { ...handle, refresh: async () => { await gate; return handle.refresh(); }, timeline: { refetch: async () => ({ epoch: "e", entries: [], rows: [], hasOlder: false, hasNewer: false }) } }; }) as unknown as typeof ref;
    const owner = plugin.call<{ mode: string }>(getDigest, { agentId: "two" }), other = plugin.call(getDigest, { agentId: "two" }, ALPHA);
    await assert.rejects(other); release(); assert.equal((await owner).mode, "full");
    assert.equal((await plugin.call<{ agentId: string }>(getAgentResult, { agentId: "two" })).agentId, "two");
    await assert.rejects(plugin.call(getAgentResult, { agentId: "two" }, ALPHA), /outside session scope/);
    const clocks = async (caller?: Caller) => (await plugin.call<{ agents: Array<{ agentId: string }> }>(getCacheClock, {}, caller)).agents.map(entry => entry.agentId);
    assert.deepEqual(await clocks(), ["one", "two"]); assert.deepEqual(await clocks(ALPHA), ["one"]); assert.deepEqual(await clocks(NOTHING), []);
  } finally { await plugin.stop(); }
});

test("an older host has one client for everyone and is asked nothing more", async () => {
  const plugin = await world({ older: true });
  let terminals = 0; (plugin.daemon.paseo as unknown as { terminals: { list(): Promise<object> } }).terminals.list = async () => { terminals++; return {}; };
  try {
    const { longest: _longest, ...seen } = await told(plugin);
    assert.deepEqual(seen, { ...numbers([...SESSIONS, "cli"]), names: [...SESSIONS, "cli"], folders: ["alpha", "beta", "cli-secret"], busiest: "gone" });
    assert.equal(terminals, 0);
  } finally { await plugin.stop(); }
});

for (const older of [false, true]) test(`a reply the hooks missed is found and marked as waiting, for whoever may see its session (${older ? "older host" : "Paseo 0.23"})`, async () => {
  const plugin = await world({ older }), ref = plugin.daemon.paseo.agents.ref, waiting = async (caller?: Caller) => (await plugin.telemetry(caller)).agents.filter(agent => agent.replyAsks).map(agent => agent.agentId).sort();
  try {
    // Both turns were stopped after the reply was written: the end says nothing of it.
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    plugin.daemon.paseo.agents.ref = ((id: string) => ({ ...ref(id), timeline: { refetch: async () => (await gate, { epoch: "e", hasOlder: false, hasNewer: false, entries: [
      { seqStart: 1, seqEnd: 1, timestamp: at(-30), turnId: "t", item: { type: "user_message", messageId: "u", text: "go" } }, { seqStart: 2, seqEnd: 2, timestamp: at(-28), turnId: "t", item: { type: "assistant_message", messageId: "a", text: "The first part is in place. Shall I go on with the second?" } }] }) } })) as unknown as typeof ref;
    for (const id of ["one", "two"]) { const agent = { ...session(id), projectId: FOLDER[id], projectName: id, projectRootPath: null }; await plugin.hook("agent.turn_started", { agent, turnId: `cut-${id}` }); await plugin.hook("agent.turn_ended", { agent, turnId: `cut-${id}`, outcome: { kind: "canceled" }, timeline: [{ type: "user_message", messageId: "u", text: "go" }] }); }
    await new Promise(resolve => setTimeout(resolve, 60));
    const before = await waiting(); assert.deepEqual(before.filter(id => id === "one" || id === "two"), [], "the answer does not wait for the check"); release();
    assert.ok(await until(async () => (await waiting()).filter(id => id === "one" || id === "two").length === 2, 3_000), "both replies are found");
    if (!older) { assert.deepEqual((await waiting(ALPHA)).filter(id => id === "one" || id === "two"), ["one"]); assert.deepEqual(await waiting(NOTHING), []); }
    assert.equal((await plugin.stats()).totals.sessions, 3, "and the statistics have every session meanwhile");
  } finally { await plugin.stop(); }
});

for (const older of [false, true]) test(`the usage of sessions that ended before the plugin started is counted, for whoever may see them (${older ? "older host" : "Paseo 0.23"})`, async () => {
  const early = ["one", "two", "early"], daemon = sessionsDaemon(...early.map(id => session(id, { lastUsage: { inputTokens: 100 + id.length, outputTokens: 7 } }))), plugin = await world({ older, daemon });
  // On a real host the list takes longer than the call that asked for it.
  const list = daemon.paseo.agents.list; daemon.paseo.agents.list = (async options => { if (options?.sort?.[0]?.key === "updated_at") await new Promise(resolve => setTimeout(resolve, 80)); return list(options); }) as typeof list;
  const reported = async (caller?: Caller) => (await plugin.analytics(caller)).usage.map(sample => sample.agentId).sort();
  try {
    await reported(); assert.ok(await until(async () => (await reported()).length === 3, 3_000), "all three are counted");
    assert.deepEqual(await reported(), ["early", "one", "two"]);
    if (!older) { assert.deepEqual(await reported({ sessionId: "limited", hidden: ["two", "early"] }), ["one"]); assert.deepEqual(await reported({ sessionId: "none", hidden: early }), []); }
    assert.equal((await plugin.stats()).totals.sessions, 3);
  } finally { await plugin.stop(); }
});
