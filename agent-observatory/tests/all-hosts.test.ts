import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { buildAllHosts, otherHosts, remoteHostIds, rowKey, rowTarget, type HostInput, type HostRead, type RemoteHost } from "../shared/all-hosts";
import { createAgentDirectory, type AgentDirectoryApi, type AgentDirectoryListOptions, type ObservatoryState } from "../shared/directory-store";
import { needsAttention } from "../shared/dashboard-model";
import { normalizeAgent, type AgentRecord, type AgentSource } from "../shared/model";
import { createHostDirectories, type HostDirectory } from "../client/host-directories";
import { bindTranslator, createTranslator, translator, type Catalog } from "../shared/i18n";
import { BUILTIN_CATALOGS } from "../server/locales";
import { createLocaleService } from "../server/i18n-server";

// 所有主机 (issue #37): this host's rows and other hosts' rows in one list, each with its host.
const at = (minutes: number) => new Date(Date.parse("2026-11-30T12:00:00Z") - minutes * 60_000).toISOString();
const agent = (id: string, source: Partial<AgentSource> = {}): AgentRecord => normalizeAgent({ id, title: id, status: "idle", createdAt: at(120), updatedAt: at(5), lastUserMessageAt: at(60), ...source });
const running = (id: string, minutes = 5, source: Partial<AgentSource> = {}) => agent(id, { status: "running", activeTurn: { startedAt: at(minutes) }, updatedAt: at(minutes), ...source });
const unread = (id: string, minutes = 10, source: Partial<AgentSource> = {}) => agent(id, { requiresAttention: true, attentionReason: "finished", attentionTimestamp: at(minutes), updatedAt: at(minutes), ...source });
const read = (agents: AgentRecord[], patch: Partial<HostRead> = {}): HostRead => ({ agents, loading: false, error: null, truncated: false, ...patch });
const self = { serverId: "here", label: "Desk" };
const hosts: HostInput[] = [{ serverId: "here", label: "Desk", status: "online" }, { serverId: "build", label: "Build box", status: "online" }, { serverId: "gpu", label: "GPU rig", status: "online" }];
const local = (agents: AgentRecord[], attention = (record: AgentRecord) => needsAttention(record), patch: Partial<HostRead> = {}) => ({ ...read(agents, patch), attention });
const rows = (view: ReturnType<typeof buildAllHosts>) => view.rows.map(row => `${row.group}:${row.hostLabel}:${row.agent.id}`);

test("every connected host's sessions that need you or run are one list, each row labelled with its host and keyed by host and agent", () => {
  const remote = new Map<string, RemoteHost>([
    ["build", { read: read([running("shared-id", 2, { title: "Image pipeline" }), unread("report"), agent("quiet", { requiresAttention: false, attentionReason: "finished", attentionTimestamp: at(30) })]), failure: null }],
    ["gpu", { read: read([agent("eval", { status: "error", requiresAttention: true, attentionReason: "error", attentionTimestamp: at(20), lastError: "CUDA out of memory" })]), failure: null }],
  ]);
  const view = buildAllHosts({ self, hosts, local: local([running("shared-id", 8, { title: "Payments refactor" }), agent("waiting", { status: "running", pendingPermissions: [{ id: "p", kind: "tool", title: "npm test" }] })]), remote, options: {} });
  assert.deepEqual(rows(view), ["attention:Desk:waiting", "attention:GPU rig:eval", "attention:Build box:report", "running:Build box:shared-id", "running:Desk:shared-id"]);
  // The same agent id on two hosts is two rows, each with its own host, title and key.
  const shared = view.rows.filter(row => row.agent.id === "shared-id");
  assert.deepEqual(shared.map(row => [row.hostId, row.agent.title, row.local]), [["build", "Image pipeline", false], ["here", "Payments refactor", true]]);
  assert.equal(new Set(view.rows.map(row => row.key)).size, view.rows.length);
  assert.equal(rowKey("build", "shared-id") === rowKey("here", "shared-id"), false);
  assert.deepEqual(view.hosts.map(host => [host.serverId, host.local, host.phase, host.attention, host.running]), [["here", true, "ready", 1, 1], ["build", false, "ready", 1, 1], ["gpu", false, "ready", 1, 0]]);
  assert.deepEqual([view.attention, view.running], [3, 2]);
});

test("this host keeps the board's own rule; other hosts count what Paseo reports, without snoozes, subagent results only when asked", () => {
  const snoozed = unread("snoozed-here"), child = (id: string) => unread(id, 12, { parentAgentId: "parent" });
  const remote = new Map<string, RemoteHost>([["build", { read: read([unread("unread-there"), child("child-there"), agent("closed-there", { status: "closed" }),
    agent("archived-there", { requiresAttention: true, attentionReason: "finished", attentionTimestamp: at(3), archivedAt: at(1) }), running("insight", 1, { labels: { "observatory.role": "insight" } })]), failure: null }]]);
  const board = (record: AgentRecord) => record.id !== "snoozed-here" && needsAttention(record);
  const view = buildAllHosts({ self, hosts: hosts.slice(0, 2), local: local([snoozed, child("child-here")], board), remote, options: {} });
  assert.deepEqual(rows(view), ["attention:Build box:unread-there"], "snoozed here, a subagent's result, a closed, an archived and an analysis-runner session are not listed");
  const counted = buildAllHosts({ self, hosts: hosts.slice(0, 2), local: local([child("child-here")], record => needsAttention(record, false, { childCompletions: true })), remote, options: { childCompletions: true } });
  assert.deepEqual(rows(counted).sort(), ["attention:Build box:child-there", "attention:Build box:unread-there", "attention:Desk:child-here"]);
});

test("a host that is offline, connecting, failing or still loading shows its state and no stale rows; the others are unaffected", () => {
  const stale = read([running("stale")]);
  const list: HostInput[] = [{ serverId: "here", label: "Desk", status: "online" }, { serverId: "off", label: "Laptop", status: "offline" }, { serverId: "wait", label: "Staging", status: "connecting" },
    { serverId: "idle", label: "Idle", status: "idle" }, { serverId: "bad", label: "Broken", status: "error" }, { serverId: "borrow", label: "Borrow", status: "online" },
    { serverId: "slow", label: "Slow", status: "online" }, { serverId: "fail", label: "Failing", status: "online" }, { serverId: "new", label: "New", status: "online" }, { serverId: "big", label: "Big", status: "online" }];
  const remote = new Map<string, RemoteHost>([["off", { read: stale, failure: null }], ["wait", { read: stale, failure: null }], ["bad", { read: stale, failure: null }],
    ["borrow", { read: null, failure: "Paseo host is disconnected: borrow" }], ["slow", { read: read([], { loading: true }), failure: null }],
    ["fail", { read: read([running("kept")], { error: "timeout" }), failure: null }], ["big", { read: read([running("many")], { truncated: true }), failure: null }]]);
  const view = buildAllHosts({ self, hosts: list, local: local([running("mine")]), remote, options: {} });
  assert.deepEqual(view.hosts.map(host => [host.serverId, host.phase]), [["here", "ready"], ["off", "offline"], ["wait", "connecting"], ["idle", "connecting"], ["bad", "error"],
    ["borrow", "failed"], ["slow", "loading"], ["fail", "failed"], ["new", "loading"], ["big", "ready"]]);
  assert.deepEqual(rows(view).sort(), ["running:Big:many", "running:Desk:mine", "running:Failing:kept"], "rows of an unreachable host are never shown; a failed read keeps its last rows");
  assert.equal(view.hosts.find(host => host.serverId === "borrow")?.error, "Paseo host is disconnected: borrow");
  assert.equal(view.hosts.find(host => host.serverId === "fail")?.error, "timeout");
  assert.equal(view.hosts.find(host => host.serverId === "big")?.truncated, true);
  // This host going offline hides its rows too.
  const offline = buildAllHosts({ self, hosts: [{ serverId: "here", label: "Desk", status: "offline" }, hosts[1]!], local: local([running("mine")]), remote: new Map(), options: {} });
  assert.deepEqual([offline.hosts[0]!.phase, offline.rows.length], ["offline", 0]);
});

test("this host comes first even when the app does not list it; ten or more hosts keep the app's order, each listed once", () => {
  const many: HostInput[] = Array.from({ length: 12 }, (_, index) => ({ serverId: `host-${index}`, label: `Worker ${index}`, status: "online" as const }));
  // The same nightly job on every host: equal sessions, so the app's host order decides.
  const remote = new Map<string, RemoteHost>(many.map(host => [host.serverId, { read: read([running("nightly", 3)]), failure: null }]));
  const view = buildAllHosts({ self, hosts: [...many, many[3]!], local: local([]), remote, options: {} });
  assert.deepEqual(view.hosts.map(host => host.serverId), ["here", ...many.map(host => host.serverId)]);
  assert.deepEqual([view.hosts[0]!.label, view.hosts[0]!.status], ["Desk", "online"]);
  assert.deepEqual(view.rows.map(row => row.hostId), many.map(host => host.serverId));
  assert.equal(new Set(view.rows.map(row => row.key)).size, 12);
  // An app label wins over the screen's for this host; a host without a label shows its id.
  const labelled = buildAllHosts({ self, hosts: [{ serverId: "here", label: "Desk (renamed)", status: "online" }, { serverId: "anon", label: "", status: "online" }], local: local([]), remote: new Map(), options: {} });
  assert.deepEqual(labelled.hosts.map(host => host.label), ["Desk (renamed)", "anon"]);
  // Daemons on one machine all take its hostname: other hosts named alike are told apart by their server id, on chips and rows.
  const alike = buildAllHosts({ self, hosts: [{ serverId: "here", label: "box", status: "online" }, { serverId: "srv_b", label: "box", status: "online" }, { serverId: "srv_c", label: "vm", status: "online" }, { serverId: "srv_d", label: "vm", status: "online" }, { serverId: "srv_e", label: "solo", status: "online" }],
    local: local([running("mine")]), remote: new Map([["srv_b", { read: read([running("theirs")]), failure: null }]]), options: {} });
  assert.deepEqual(alike.hosts.map(host => host.label), ["box", "box · srv_b", "vm · srv_c", "vm · srv_d", "solo"]);
  assert.deepEqual(alike.rows.map(row => row.hostLabel).sort(), ["box", "box · srv_b"]);
});

test("a row opens where it lives: this host's in the board's detail, another host's in Paseo on that host, never another", () => {
  const remote = new Map<string, RemoteHost>([["build", { read: read([running("same")]), failure: null }], ["gpu", { read: read([running("same")]), failure: null }]]);
  const view = buildAllHosts({ self, hosts, local: local([running("same")]), remote, options: {} });
  // Three equal sessions with one id: this host first, then the app's order, each opening on its own host.
  assert.deepEqual(view.rows.map(row => [row.hostId, rowTarget(row)]), [["here", { kind: "detail", agentId: "same" }],
    ["build", { kind: "host", serverId: "build", agentId: "same" }], ["gpu", { kind: "host", serverId: "gpu", agentId: "same" }]]);
});

test("the view is offered only with another host; only other hosts that are online are read", () => {
  assert.equal(otherHosts([{ serverId: "here", label: "Desk", status: "online" }], "here"), 0, "one host: nothing changes");
  assert.equal(otherHosts([], "here"), 0, "an app that names no hosts");
  assert.equal(otherHosts([{ serverId: "here", label: "Desk" }, { serverId: "off", label: "Laptop", status: "offline" }, { serverId: "off", label: "Laptop", status: "offline" }], "here"), 1);
  assert.deepEqual(remoteHostIds([{ serverId: "here", label: "Desk", status: "online" }, { serverId: "a", label: "A", status: "online" }, { serverId: "b", label: "B", status: "connecting" },
    { serverId: "c", label: "C", status: "offline" }, { serverId: "d", label: "D", status: "error" }, { serverId: "a", label: "A", status: "online" }], "here"), ["a"]);
});

function fakeDirectory(name: string, log: string[]) {
  const listeners = new Set<() => void>();
  let state: ObservatoryState = { agents: [], loading: true, error: null, lastSyncedAt: null, isRefreshing: false, truncated: false, live: false };
  const directory: HostDirectory = { getSnapshot: () => state, subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; }, refresh: async () => { log.push(`refresh ${name}`); } };
  return { directory, set(patch: Partial<ObservatoryState>) { state = { ...state, ...patch }; listeners.forEach(listener => listener()); }, get listeners() { return listeners.size; } };
}

test("other hosts' directories: one per connected host, released when it goes, renewed when Paseo switches its connection", async () => {
  const log: string[] = [], apis = new Map<string, object>(), directories = new Map<object, ReturnType<typeof fakeDirectory>>();
  let refuse: string | null = null;
  const store = createHostDirectories({
    client(serverId) { if (refuse === serverId) throw new Error(`Paseo host is disconnected: ${serverId}`); let api = apis.get(serverId); if (!api) { api = { serverId }; apis.set(serverId, api); } return api; },
    retain(api) { const name = (api as { serverId: string }).serverId, fake = fakeDirectory(name, log); directories.set(api, fake); log.push(`retain ${name}`); return { directory: fake.directory, release: () => log.push(`release ${name}`) }; },
  });
  let notified = 0;
  store.subscribe(() => notified++);
  store.sync(["build", "gpu"]);
  assert.deepEqual(log, ["retain build", "retain gpu"]);
  assert.deepEqual([...store.getSnapshot().keys()], ["build", "gpu"]);
  assert.equal(store.getSnapshot().get("build")?.read?.loading, true);
  // A directory update is published at once.
  directories.get(apis.get("build")!)!.set({ agents: [running("job")], loading: false });
  assert.deepEqual(store.getSnapshot().get("build")?.read?.agents.map(record => record.id), ["job"]);
  assert.ok(notified >= 2);
  // The same API again: nothing is read twice.
  store.sync(["build", "gpu"]);
  assert.deepEqual(log, ["retain build", "retain gpu"]);
  // Paseo switched gpu's connection: the old API's directory is released, the new one read.
  apis.delete("gpu");
  store.sync(["build", "gpu"]);
  assert.deepEqual(log.slice(2), ["release gpu", "retain gpu"]);
  // gpu goes offline: released; a host whose API cannot be borrowed is recorded with the reason, then read once it can be.
  refuse = "late";
  store.sync(["build", "late"]);
  assert.deepEqual(log.slice(4), ["release gpu"]);
  assert.deepEqual(store.getSnapshot().get("late"), { read: null, failure: "Paseo host is disconnected: late" });
  refuse = null;
  store.sync(["build", "late"]);
  assert.deepEqual(log.slice(5), ["retain late"]);
  assert.equal(store.getSnapshot().get("late")?.failure, null);
  await store.refresh();
  assert.deepEqual(log.slice(6).sort(), ["refresh build", "refresh late"]);
  // The view closes: every directory is released and stops notifying.
  store.sync([]);
  assert.deepEqual(log.slice(8).sort(), ["release build", "release late"]);
  assert.equal(store.getSnapshot().size, 0);
  assert.equal([...directories.values()].every(fake => fake.listeners === 0), true);
  store.dispose();
});

test("another host's directory reads only what needs you and what runs, through Paseo's filters; the board's own reads take the whole directory", async () => {
  const calls: Array<AgentDirectoryListOptions["filter"] & { scope?: "active" }> = [];
  const entries: AgentSource[] = [{ id: "needs", status: "idle", requiresAttention: true, attentionReason: "finished", attentionTimestamp: at(1), updatedAt: at(1) },
    { id: "runs", status: "running", updatedAt: at(2) }, { id: "starts", status: "initializing", updatedAt: at(3) }, { id: "idle", status: "idle", updatedAt: at(4) }];
  // A daemon that ignores the filters returns everything; the client keeps only what each pass asked for.
  const api: AgentDirectoryApi = { async list(options) { calls.push({ ...structuredClone(options.filter), ...(options.scope ? { scope: options.scope } : {}) }); return { entries: entries.map(source => ({ agent: source })), pageInfo: { nextCursor: null, hasMore: false } }; } };
  // Each store is stopped even when an assertion fails: its poll timer would keep the test runner waiting.
  const read = async (options: Parameters<typeof createAgentDirectory>[1], check: (store: ReturnType<typeof createAgentDirectory>) => void) => {
    calls.length = 0;
    const store = createAgentDirectory(api, options);
    try { store.start(); await store.refresh(); check(store); } finally { store.stop(); }
  };
  await read({ includeArchived: false, reads: "live" }, store => {
    assert.deepEqual(calls, [{ includeArchived: false, requiresAttention: true }, { includeArchived: false, requiresAttention: true, scope: "active" }, { includeArchived: false, statuses: ["running", "initializing"] }], "never a read of the whole directory");
    assert.deepEqual(store.getSnapshot().agents.map(record => record.id).sort(), ["needs", "runs", "starts"]);
  });
  await read({ includeArchived: false }, store => {
    assert.deepEqual(calls, [{ includeArchived: false, requiresAttention: true }, { includeArchived: false, requiresAttention: true, scope: "active" }, { includeArchived: false }], "the attention queue, the same in open workspaces only (issue #75), then the whole directory");
    assert.equal(store.getSnapshot().agents.length, 4);
  });
  await read({ includeArchived: true, reads: "live" }, () => assert.deepEqual(calls, [{ includeArchived: true }], "an archive read is one full pass, as before"));
});

test("a live read cut short by a full directory says so", async () => {
  const api: AgentDirectoryApi = { async list(options) {
    const ids = options.filter.requiresAttention ? ["a1", "a2"] : ["r1", "r2"];
    return { entries: ids.map(id => ({ agent: { id, status: "running", requiresAttention: !!options.filter.requiresAttention, updatedAt: at(1) } })), pageInfo: { nextCursor: null, hasMore: false } };
  } };
  const store = createAgentDirectory(api, { includeArchived: false, reads: "live", maxAgents: 2 });
  try { store.start(); await store.refresh(); assert.equal(store.getSnapshot().truncated, true); } finally { store.stop(); }
});

test("a custom language without 所有主机's messages shows them in English, never as message ids", async () => {
  const home = await mkdtemp(join(tmpdir(), "obs-hosts-i18n-"));
  const handlers = new Map<string, (input: any) => Promise<any>>();
  let values = { language: "es" };
  const listeners = new Set<(state: unknown) => void>();
  const host = {
    registerSettings: () => ({ read: async () => ({ status: "ready", values }), subscribe(listener: (state: unknown) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; } }),
    handle(contract: { name: string }, callback: (input: any) => Promise<any>) { handlers.set(contract.name, callback); },
  } as unknown as PluginServerContext;
  const previous = translator();
  const folder = join(home, "plugin-data", "agent-observatory", "locales");
  await mkdir(folder, { recursive: true });
  // A Spanish catalog written before this version: it translates the session list, not the new view.
  await writeFile(join(folder, "es.json"), JSON.stringify({ $meta: { name: "Español" }, coreDashboard: { sessions2: "Sesiones" }, secondarySessionList: { needsYou: "Te necesita" } }));
  const service = createLocaleService(host, { pluginId: "agent-observatory", builtins: BUILTIN_CATALOGS, home });
  try {
    await service.ready;
    values = { language: "es" };
    for (const listener of listeners) listener({ status: "ready", values });
    const call = (name: string, input: unknown) => handlers.get(name)!(input);
    const first = await call("i18n.catalog", { device: "es-ES", part: 0 });
    let text = first.text;
    for (let part = 1; part < first.parts; part++) text += (await call("i18n.catalog", { device: "es-ES", hash: first.hash, part })).text;
    assert.equal(first.language, "es");
    const say = createTranslator("es", [JSON.parse(text) as Catalog]).t;
    assert.equal(say("coreDashboard.sessions2"), "Sesiones");
    assert.equal(say("secondarySessionList.needsYou"), "Te necesita");
    assert.equal(say("coreAllHosts.tab"), "All hosts");
    assert.equal(say("coreAllHosts.thisHost", { host: "Desk" }), "Desk (this host)");
    assert.equal(say("coreAllHosts.hostCounts", { host: "Build box", attention: 2, running: 1 }), "Build box: needs you 2, running 1");
    assert.equal(say("coreAllHosts.row", { title: "Deploy", state: "Running", host: "GPU rig" }), "Deploy, Running, on GPU rig");
    // A client bound to that catalog says the same.
    bindTranslator(createTranslator("es", [JSON.parse(text) as Catalog]));
    const { t } = await import("../shared/text");
    assert.equal(t("coreAllHosts.offline"), "Offline");
  } finally { bindTranslator(previous); service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); }
});
