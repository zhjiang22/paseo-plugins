import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AttentionIndex, registerAttention, type AttentionSources } from "../server/attention";
import { registerBackground } from "../server/background";
import { CallerAccess, CALLER_KEEP_MS } from "../server/caller-access";
import type { PaseoApi } from "../server/paseo-types";
import { registerSidebarLabels, SidebarLabels } from "../server/sidebar-labels";
import { StatsDirectory } from "../server/stats-directory";
import { getSidebarLabelStatus, type AlertSettings, type SidebarLabelStatus } from "../shared/alerts";
import { getAttention, getLiveExtras, seeLiveIssue, type AttentionResponse, type AttentionSummary, type LiveExtra, type LiveExtrasResponse } from "../shared/attention";
import { getBackground, type BackgroundAgent } from "../shared/background";
import { callerClient, pluginHost, sessionsDaemon } from "./caller-host";

// Paseo 0.23: a call's client is closed when its handler returns, and a caller can be limited to some projects while the plugin's own
// client sees every session. One index answers all of them.

const T0 = Date.parse("2026-12-29T08:00:00.000Z"), at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
/** A session that finished and was not opened since. */
const finished = (id: string, minutes = 0, patch: Record<string, unknown> = {}) => ({ id, title: `title-${id}`, cwd: `/work/${id}`, status: "idle", workspaceId: `ws-${id}`, createdAt: at(minutes - 5), updatedAt: at(minutes), lastUserMessageAt: at(minutes - 2),
  requiresAttention: true, attentionReason: "finished", attentionTimestamp: at(minutes), ...patch });
const running = (id: string, minutes = 0, patch: Record<string, unknown> = {}) => finished(id, minutes, { status: "running", requiresAttention: false, attentionReason: null, attentionTimestamp: null, activeTurn: { startedAt: at(minutes) }, ...patch });
const CHIME: AlertSettings = { chime: true, chimeQuestion: true, chimeApproval: true, chimeQuota: true, chimeError: true, chimeDone: true, chimeSubagents: false, quietFrom: "", quietTo: "", sidebarLabels: false, sidebarPin: false };
const sources = (patch: Partial<AttentionSources> = {}): AttentionSources => ({ telemetry: async () => ({ startedAt: at(0), persistenceError: null, agents: [], events: [] }), background: () => [], isLive: () => false,
  receipts: async () => ({ receipts: [], archiveOrigins: [] }), preferences: async () => ({ snoozes: [], settings: { childCompletions: false } }), alerts: () => CHIME, ...patch });
const summary = (value: AttentionResponse): AttentionSummary => { assert.equal(value.mode, "full"); return value as AttentionSummary & { mode: "full" }; };
const titles = (value: AttentionResponse) => summary(value).entries.map(entry => entry.agentId).sort();
const extras = (value: LiveExtrasResponse): LiveExtra[] => { assert.equal(value.mode, "full"); return value.mode === "full" ? value.agents : []; };
const lists = (used: readonly string[]) => used.filter(name => name === "agents.list").length;

/** The badge on a 0.23 host, or (`older`) on one with a single client; `read` is one poll of an app. */
function badge(daemon: ReturnType<typeof sessionsDaemon>, options: { older?: boolean; sources?: Partial<AttentionSources>; clock?: { now: number } } = {}) {
  const clock = options.clock ?? { now: T0 }, host = pluginHost(options.older ? undefined : daemon.paseo), access = new CallerAccess(host.server, () => clock.now);
  const index = registerAttention(host.server, sources(options.sources), { now: () => clock.now }, access);
  return { ...host, access, index, clock, read: (caller: Parameters<typeof host.call>[3] = {}, api: PaseoApi = daemon.paseo) => host.call<AttentionResponse>(getAttention, {}, api, caller) };
}

for (const older of [false, true]) test(`the badge follows the sessions after the call that started it returned (${older ? "older host" : "Paseo 0.23"})`, async () => {
  const daemon = sessionsDaemon(finished("one"), finished("two")), { index, read, call } = badge(daemon, { older });
  try {
    assert.equal(summary(await read({ sessionId: "app" })).count, 2);
    daemon.change(running("three", 1)); daemon.change(finished("three", 3));
    const third = summary(await read({ sessionId: "app" }));
    assert.equal(third.count, 3); assert.equal(third.failed, false);
    assert.deepEqual(third.chime?.events.map(event => event.id.split("|")[0]).sort(), ["one", "three", "two"], "the chime hears of it too");
    // The attention notes come over a stream of their own.
    daemon.emit({ type: "agent_attention_required", payload: { agentId: "three", reason: "finished", timestamp: at(3), notification: { body: "All done" } } });
    assert.deepEqual(extras(await call<LiveExtrasResponse>(getLiveExtras, {}, daemon.paseo, { sessionId: "app" })).map(extra => [extra.agentId, extra.note]), [["three", "All done"]]);
  } finally { index.close(); }
});

test("a caller limited to some projects is told of its own sessions only, whoever started the index", async () => {
  const hidden = ["two", "asking", "gone-schedule"], daemon = sessionsDaemon(finished("one"), finished("two"), finished("no-workspace", 0, { workspaceId: null }),
    running("asking", 0, { pendingPermissions: [{ id: "p1", kind: "tool", name: "Bash", title: "rm -rf dist" }] }));
  const schedules = [{ id: "mine" }, { id: "gone-schedule" }], failed = ["mine", "gone-schedule", "gone-schedule"];
  Object.assign(daemon.paseo, { schedules: { list: async () => schedules } });
  const { index, read, call } = badge(daemon, { sources: { scheduleFailures: async (_since, viewer) => { const theirs = await viewer?.schedules(); return failed.filter(id => !theirs || theirs.has(id)).length; } } });
  try {
    const owner = summary(await read({ sessionId: "owner" }));
    assert.equal(owner.count, 4); assert.equal(owner.blocking, 1); assert.equal(owner.scheduleFailures, 3);
    for (const id of ["one", "two"]) index.noteAsk(id, `Shall I go on with ${id}?`, at(1));
    const limited = await read({ sessionId: "limited", hidden }), view = summary(limited);
    assert.deepEqual(titles(limited), ["no-workspace", "one"], "a session without a workspace is its own when its client lists it");
    assert.equal(view.count, 2); assert.equal(view.blocking, 0); assert.equal(view.scheduleFailures, 1);
    assert.deepEqual(view.chime?.events.map(event => event.id.split("|")[0]).sort(), ["no-workspace", "one"]);
    assert.doesNotMatch(JSON.stringify(limited), /two|asking|rm -rf/);
    const live = (caller: object) => call<LiveExtrasResponse>(getLiveExtras, {}, daemon.paseo, caller);
    assert.deepEqual(extras(await live({ sessionId: "limited", hidden })).map(extra => extra.agentId), ["one"]);
    assert.deepEqual(extras(await live({ sessionId: "owner" })).map(extra => extra.agentId).sort(), ["one", "two"]);
    // One the caller cannot see that finishes later stays out as well, and the owner still gets everything.
    daemon.change(finished("later", 5)); hidden.push("later");
    assert.equal(summary(await read({ sessionId: "limited", hidden })).count, 2);
    assert.equal(summary(await read({ sessionId: "owner" })).count, 5);
  } finally { index.close(); }
});

test("a caller whose own client cannot be asked is told of no session, and of its own again once it can", async () => {
  const daemon = sessionsDaemon(...Array.from({ length: 230 }, (_, n) => finished(`s${n}`, -n))), { index, read, call } = badge(daemon);
  const refused = { ...daemon.paseo, agents: { ...daemon.paseo.agents, list: async () => { throw new Error("Session is not authorized for fetch_agents_request"); } } } as unknown as PaseoApi;
  try {
    assert.equal(summary(await read({ sessionId: "owner" })).count, 230);
    index.noteAsk("s1", "Shall I go on?", at(1));
    const view = summary(await read({ sessionId: "other" }, refused));
    assert.deepEqual([view.count, view.entries.length, view.failed], [0, 0, true], "reported as a failed read, so the app shows no number");
    await assert.rejects(call(getLiveExtras, {}, refused, { sessionId: "other" }), /not authorized/);
    assert.equal(summary(await read({ sessionId: "other" })).count, 230, "a failure is not kept");
  } finally { index.close(); }
});

test("polls do not read the caller's list each time: once a minute, and one page for a session it has no word on", async () => {
  const daemon = sessionsDaemon(...Array.from({ length: 230 }, (_, n) => finished(`s${n}`, -n))), { index, read, call, clock } = badge(daemon);
  const poll = async (sessionId?: string) => { const used: string[] = []; const { count } = summary(await read({ sessionId, used })); return { count, lists: lists(used) }; };
  try {
    assert.deepEqual(await poll("app"), { count: 230, lists: 2 }, "both pages");
    assert.deepEqual(await poll("app"), { count: 230, lists: 0 });
    const used: string[] = []; await call(getLiveExtras, {}, daemon.paseo, { sessionId: "app", used }); assert.equal(lists(used), 0);
    daemon.change(finished("new", 1));
    assert.deepEqual(await poll("app"), { count: 231, lists: 1 }, "a new session is counted at once");
    assert.deepEqual(await poll("app"), { count: 231, lists: 0 });
    // An old session that comes back (restored) is among the latest updates, not the latest created.
    daemon.change(finished("restored", 2, { createdAt: at(-9_999) }));
    assert.deepEqual(await poll("app"), { count: 232, lists: 1 });
    assert.deepEqual(await poll("phone"), { count: 232, lists: 2 }, "every session of the app has its own limits");
    clock.now += CALLER_KEEP_MS;
    assert.deepEqual(await poll("app"), { count: 232, lists: 2 }, "read again after a minute");
    assert.equal((await poll()).lists, 2); assert.equal((await poll()).lists, 2, "nothing is kept for a caller without a session");
    const together = await Promise.all([poll("tablet"), poll("tablet"), poll("tablet")]);
    assert.deepEqual(together.map(item => item.lists).sort(), [0, 0, 2], "polls that arrive together share one read");
  } finally { index.close(); }
});

test("a limit set while the session is connected holds within a minute", async () => {
  const daemon = sessionsDaemon(finished("one"), finished("two")), { index, read, clock } = badge(daemon);
  try {
    assert.equal(summary(await read({ sessionId: "app" })).count, 2);
    clock.now += CALLER_KEEP_MS;
    assert.deepEqual(titles(await read({ sessionId: "app", hidden: ["two"] })), ["one"]);
  } finally { index.close(); }
});

test("an older host has one client and no limited caller: the badge answers without a read of its own", async () => {
  const daemon = sessionsDaemon(finished("one"), finished("two")), { index, read, access } = badge(daemon, { older: true });
  try {
    assert.equal(access.of({ paseo: daemon.paseo }), undefined);
    assert.equal(summary(await read()).count, 2);
    const list = daemon.paseo.agents.list; let asked = 0;
    daemon.paseo.agents.list = ((options: never) => { asked++; return list(options); }) as typeof list;
    assert.equal(summary(await read()).count, 2); assert.equal(asked, 0);
  } finally { index.close(); }
  // Nor is there anything to cut for a call that runs on the plugin's own client.
  assert.equal(new CallerAccess(pluginHost(daemon.paseo).server).of({ paseo: daemon.paseo }), undefined);
});

test("a subagent the caller cannot see does not hold its parent back, and what the index watches stays whole", async () => {
  const parent = finished("parent"), child = running("child", 0, { labels: { "paseo.parent-agent-id": "parent" } });
  const daemon = sessionsDaemon(parent, child), { index, read } = badge(daemon);
  try {
    assert.equal(summary(await read({ sessionId: "owner" })).count, 0, "its subagent still works");
    assert.deepEqual(titles(await read({ sessionId: "limited", hidden: ["child"] })), ["parent"], "as on the caller's own page");
  } finally { index.close(); }
  // Its own turn waits on that subagent: quiet, not stuck, also when only the limited caller polls.
  const clock = { now: T0 }, waiting = new AttentionIndex(sources({ isLive: id => id === "parent" }), { now: () => clock.now });
  const quiet = sessionsDaemon(running("parent"), child);
  try {
    await waiting.attach(quiet.paseo);
    const viewer = { sessions: async (ids: readonly string[]) => new Set(ids.filter(id => id !== "child")), workspaces: async () => new Set<string>(), schedules: async () => new Set<string>(), scope: async () => null };
    for (let minute = 0; minute < 14; minute++) { clock.now = T0 + minute * 60_000; await waiting.read({}, viewer); await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setImmediate(resolve)); }
    assert.deepEqual(waiting.extras(), []);
  } finally { waiting.close(); }
});

test("知道了 on a live issue needs a session the caller can see", async () => {
  const daemon = sessionsDaemon(running("one")), { index, call } = badge(daemon), seen: string[] = [];
  index.seeIssue = agentId => { seen.push(agentId); return true; };
  const see = (caller: object) => call(seeLiveIssue, { agentId: "one", key: "k" }, daemon.paseo, caller);
  try {
    assert.deepEqual(await see({ sessionId: "limited", hidden: ["one"] }), { ok: false }); assert.deepEqual(seen, []);
    assert.deepEqual(await see({ sessionId: "owner" }), { ok: true }); assert.deepEqual(seen, ["one"]);
  } finally { index.close(); }
});

for (const older of [false, true]) test(`后台执行中 follows the subagents after the first call returned (${older ? "older host" : "Paseo 0.23, each caller its own"})`, async () => {
  const daemon = sessionsDaemon(finished("one"), finished("two")), { server, call } = pluginHost(older ? undefined : daemon.paseo);
  const { tracker, close } = registerBackground(server, { directory: new StatsDirectory(() => T0), bridge: { request: async () => ({ subagents: [] }) } });
  const read = async (caller: object = {}) => (await call<{ agents: BackgroundAgent[] }>(getBackground, {}, daemon.paseo, caller)).agents.map(agent => agent.agentId);
  try {
    assert.deepEqual(await read({ sessionId: "owner" }), []);
    for (const parentAgentId of ["one", "two"]) daemon.emit({ type: "agent.provider_subagents.update", payload: { kind: "upsert", subagent: { id: `task-${parentAgentId}`, parentAgentId, status: "running", description: "dig", createdAt: at(1), updatedAt: at(1) } } });
    assert.deepEqual(await read({ sessionId: "owner" }), ["one", "two"]);
    assert.equal(tracker.runningIds().size, 2);
    if (!older) assert.deepEqual(await read({ sessionId: "limited", hidden: ["two"] }), ["one"]);
  } finally { await close(); }
});

test("the label status counts the workspaces the caller can see, and keeps an error about another to itself", async () => {
  const daemon = sessionsDaemon(finished("one"), finished("two")), { server, call } = pluginHost(daemon.paseo), present: Record<string, string[]> = { "ws-one": [], "ws-two": [] };
  const labels = new SidebarLabels({ file: join(await mkdtemp(join(tmpdir(), "obs-label-status-")), "sidebar-labels.json"), delayMs: 3_600_000,
    host: () => ({ workspace: async id => ({ labels: present[id] ?? [], pinnedAt: null }), catalog: async () => [], pin: async () => at(0), affected: async () => 0, remove: async () => {},
      assign: async (id, label) => { if (id === "ws-bad") throw new Error("disk full at /secret/bad"); present[id]!.push(label.name); } }),
    waiting: async () => ({ phases: new Map([["ws-one", "unread"], ["ws-two", "error"], ["ws-bad", "error"]]), ready: true, known: true }) });
  registerSidebarLabels(server, labels, new CallerAccess(server));
  const status = (caller: object) => call<SidebarLabelStatus>(getSidebarLabelStatus, {}, daemon.paseo, caller);
  try {
    labels.configure({ labels: true, pin: true }); await labels.pass();
    daemon.agents.set("bad", finished("bad"));
    assert.deepEqual(await status({ sessionId: "owner" }), { state: "on", labels: 3, pins: 2, error: "disk full at /secret/bad" }, "a label whose write failed stays the plugin's");
    assert.deepEqual(await status({ sessionId: "limited", hidden: ["two", "bad"] }), { state: "on", labels: 1, pins: 1, error: null });
  } finally { await labels.close(); }
});

/** `scope` on a 0.23 host; `ask` is one poll: the sessions they may see, or "everything"; `count`: how often the plugin's own list was read. */
function limits(daemon: ReturnType<typeof sessionsDaemon>) {
  const clock = { now: T0 }, own = { ...daemon.paseo, agents: { ...daemon.paseo.agents } } as PaseoApi, { server } = pluginHost(own), access = new CallerAccess(server, () => clock.now), count = { reads: 0 };
  own.agents.list = (options => { if (!options?.page?.cursor) count.reads++; return daemon.paseo.agents.list(options); }) as typeof own.agents.list;
  const ask = async (caller: { sessionId?: string; hidden?: readonly string[]; root?: boolean; used?: string[]; api?: PaseoApi; ids?: readonly string[] } = {}) => {
    const { paseo, used, close } = callerClient(caller.api ?? daemon.paseo, caller.hidden, caller.root);
    try { const scope = await access.scope({ paseo, origin: { sessionId: caller.sessionId } } as { paseo: PaseoApi }, caller.ids); return scope ? [...daemon.agents.keys(), ...caller.ids ?? []].filter((id, index, all) => all.indexOf(id) === index && scope.has(id)).sort() : "everything"; }
    finally { close(); caller.used?.push(...used); }
  };
  return { access, clock, count, own, ask };
}

test("who sees everything: every open session is on their own list, and the host lets them ask about the root folder", async () => {
  const { ask } = limits(sessionsDaemon(finished("one"), finished("two"), finished("old", 0, { archivedAt: at(1) })));
  assert.equal(await ask({ sessionId: "owner" }), "everything");
  assert.deepEqual(await ask({ sessionId: "limited", hidden: ["two"] }), ["old", "one"], "their archived sessions are theirs");
  assert.deepEqual(await ask({ sessionId: "nothing", hidden: ["one", "two", "old"] }), []);
  // A limit that takes in every open session hides the rest: the archived ones elsewhere, the deleted ones, the runs outside Paseo.
  assert.deepEqual(await ask({ sessionId: "all-open", hidden: ["old"] }), ["one", "two"]);
  assert.deepEqual(await ask({ sessionId: "nothing-hidden-yet", hidden: [], root: false }), ["old", "one", "two"]);
  // One that takes in the root folder, but not every session.
  assert.deepEqual(await ask({ sessionId: "root-workspace", hidden: ["two"], root: true }), ["old", "one"]);
});

test("with no session open any limit covers all of them, and still hides the rest", async () => {
  const { ask } = limits(sessionsDaemon(finished("old", 0, { archivedAt: at(1) })));
  assert.deepEqual(await ask({ sessionId: "limited", hidden: ["old"] }), []);
  assert.equal(await ask({ sessionId: "owner" }), "everything");
});

test("sessions that start, end or go between the two reads never make an owner look limited", async () => {
  const daemon = sessionsDaemon(finished("one"), finished("two"), finished("three")), { access, clock, ask } = limits(daemon);
  // Their list was read for the badge, and a session started before the plugin's own.
  await access.of({ paseo: callerClient(daemon.paseo).paseo, origin: { sessionId: "owner" } } as { paseo: PaseoApi })!.sessions(["one"]);
  daemon.change(finished("new", 1));
  assert.equal(await ask({ sessionId: "owner" }), "everything");
  // More than a page of others were updated since.
  await access.of({ paseo: callerClient(daemon.paseo).paseo, origin: { sessionId: "busy" } } as { paseo: PaseoApi })!.sessions(["one"]);
  clock.now += 61_000; daemon.change(finished("quiet", -500)); for (let n = 0; n < 260; n++) daemon.change(finished(`busy${n}`, 10 + n));
  assert.equal(await ask({ sessionId: "busy" }), "everything");
  assert.notEqual(await ask({ sessionId: "limited", hidden: ["one"] }), "everything");
});

test("a session archived or deleted between the plugin's list and theirs is not one they may not see", async () => {
  const daemon = sessionsDaemon(finished("one"), finished("two"), finished("three")), { own, ask } = limits(daemon), list = own.agents.list;
  let meanwhile = () => {};
  own.agents.list = (async options => { const page = await list(options); meanwhile(); meanwhile = () => {}; return page; }) as typeof list;
  meanwhile = () => { daemon.change(finished("two", 0, { archivedAt: at(2) })); daemon.agents.delete("three"); };
  assert.equal(await ask({ sessionId: "owner" }), "everything");
  // The same while one is hidden from them.
  daemon.change(finished("four")); daemon.change(finished("five")); meanwhile = () => { daemon.agents.delete("four"); };
  assert.deepEqual(await ask({ sessionId: "limited", hidden: ["five"], root: true }), ["one", "two"]);
});

test("the plugin's own list is read once for all who ask at once, and again for who asks later", async () => {
  const { ask, count } = limits(sessionsDaemon(finished("one"), finished("two")));
  const together = await Promise.all([...["a", "b", "c"].map(sessionId => ask({ sessionId })), ask({ sessionId: "a" })]);
  assert.deepEqual([together, count.reads], [["everything", "everything", "everything", "everything"], 1]);
  assert.equal(await ask({ sessionId: "a" }), "everything"); assert.equal(count.reads, 1, "kept for a minute per connection");
  assert.equal(await ask({ sessionId: "d" }), "everything"); assert.equal(count.reads, 2);
});

test("who sees everything is asked once a minute, and a limit set meanwhile holds by then", async () => {
  const { ask, clock } = limits(sessionsDaemon(finished("one"), finished("two"))), poll = async (caller: Parameters<typeof ask>[0]) => { const used: string[] = []; const seen = await ask({ ...caller, used }); return [seen, used]; };
  assert.deepEqual(await poll({ sessionId: "app" }), ["everything", ["agents.list", "terminals.list"]]);
  for (let n = 0; n < 3; n++) assert.deepEqual(await poll({ sessionId: "app" }), ["everything", []]);
  assert.deepEqual(await poll({ sessionId: "limited", hidden: ["two"] }), [["one"], ["agents.list", "agents.list"]], "and the refused folder is not asked about: the host would log it");
  assert.deepEqual(await poll({ sessionId: "limited", hidden: ["two"] }), [["one"], []]);
  clock.now += CALLER_KEEP_MS;
  assert.deepEqual((await poll({ sessionId: "app", hidden: ["two"] }))[0], ["one"]);
});

test("an archive that takes long holds up neither the badge nor the next poll twice", async () => {
  const daemon = sessionsDaemon(finished("one"), finished("two"), finished("old", 0, { archivedAt: at(1) })), { access, ask } = limits(daemon), list = daemon.paseo.agents.list;
  let archives = 0, end!: (error: Error) => void; const stuck = new Promise<never>((_, reject) => { end = reject; });
  const slow = { ...daemon.paseo, agents: { ...daemon.paseo.agents, list: async (options: { filter?: { includeArchived?: boolean } }) => { if (options.filter?.includeArchived) { archives++; await stuck; } return list(options as never); } } } as unknown as PaseoApi;
  const polls = [1, 2, 3].map(() => ask({ sessionId: "limited", hidden: ["two"], api: slow }).catch((error: Error) => error.message));
  await new Promise(resolve => setTimeout(resolve, 20));
  const badge = access.of({ paseo: callerClient(daemon.paseo, ["two"]).paseo, origin: { sessionId: "limited" } } as { paseo: PaseoApi })!.sessions(["one", "two"]);
  assert.deepEqual([...await Promise.race([badge, new Promise<string[]>(resolve => { setTimeout(() => resolve(["held up"]), 500); })])], ["one"]);
  end(new Error("No response after 12000ms")); assert.deepEqual(await Promise.all(polls), Array(3).fill("No response after 12000ms")); assert.equal(archives, 1);
  assert.deepEqual(await ask({ sessionId: "limited", hidden: ["two"] }), ["old", "one"], "asked for again at the next poll");
});

test("a limited caller's new session is theirs at the next poll; two callers with the same sessions share a key", async () => {
  const daemon = sessionsDaemon(finished("one"), finished("two")), { access, ask } = limits(daemon), limited = { sessionId: "limited", hidden: ["two"] };
  assert.deepEqual(await ask({ ...limited, ids: ["one", "two", "gone"] }), ["one"]);
  daemon.change(finished("mine", 1));
  assert.deepEqual(await ask({ ...limited, ids: ["one", "two", "gone", "mine"] }), ["mine", "one"]);
  const key = async (sessionId: string, hidden: string[]) => (await access.scope({ paseo: callerClient(daemon.paseo, hidden).paseo, origin: { sessionId } } as { paseo: PaseoApi }))?.key;
  assert.equal(await key("a", ["two"]), await key("b", ["two"])); assert.notEqual(await key("a", ["two"]), await key("c", ["one"]));
});

test("a host that cannot answer is no verdict: the read fails, and an error past the host's check is none of it", async () => {
  const daemon = sessionsDaemon(finished("one")), { ask, own } = limits(daemon), terminals = (error: Error) => ({ ...daemon.paseo, terminals: { list: async () => { throw error; } } }) as unknown as PaseoApi;
  await assert.rejects(ask({ sessionId: "a", api: terminals(new Error("Daemon client closed")) }), /closed/);
  assert.equal(await ask({ sessionId: "a" }), "everything", "a failure is not kept");
  assert.equal(await ask({ sessionId: "b", api: terminals(Object.assign(new Error("Terminal manager not available"), { code: "handler_error" })) }), "everything");
  // The plugin's own list cannot be read: nothing to compare with.
  const list = own.agents.list; own.agents.list = async () => { throw new Error("busy"); };
  for (const caller of [{ sessionId: "c" }, { sessionId: "d", hidden: ["one"] }]) await assert.rejects(ask(caller), /busy/);
  own.agents.list = list; assert.equal(await ask({ sessionId: "c" }), "everything"); assert.deepEqual(await ask({ sessionId: "d", hidden: ["one"] }), []);
  // Nor when only the second look at it fails.
  let reads = 0; own.agents.list = (async options => { if (reads++) throw new Error("busy again"); return list(options); }) as typeof list;
  await assert.rejects(ask({ sessionId: "e", hidden: ["one"], root: true }), /busy again/);
});
