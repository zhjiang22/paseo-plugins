import assert from "node:assert/strict";
import test from "node:test";
import { AttentionIndex } from "../server/attention";
import { sessionPhase } from "../shared/attention";
import { groupDashboardRows, buildDashboardRows, needsAttention } from "../shared/dashboard-model";
import { createAgentDirectory, type AgentDirectoryApi, type AgentDirectoryListOptions, type AgentDirectorySubscription } from "../shared/directory-store";
import { acknowledgement, isUnreadCompletion, normalizeAgent, stopUnseen, type AgentRecord, type AgentSource, type ObservedStop } from "../shared/model";
import { withinRange } from "../shared/time-range";

// Issue #75: when a worktree's directory is deleted, Paseo archives the workspace but not its Agents (checked on 0.18.1 and 0.22.4,
// workspace-reconciliation-service.js). Such an Agent has no archivedAt and keeps its unread attention, though no workspace lists it
// any more. `agents.list` returns it unless the request has `scope: "active"`, which keeps only Agents of open workspaces.
const OCTOBER = "2026-10-02T09:00:00.000Z", NOW = Date.parse("2026-12-23T10:00:00.000Z"), RECENT = "2026-12-23T09:00:00.000Z";
type Source = Omit<AgentSource, "updatedAt"> & { id: string; workspaceId: string; updatedAt: string };
type Observer = Parameters<AgentDirectorySubscription["subscribe"]>[0];
const unread = (id: string, workspaceId: string, at: string, changes: Partial<Omit<AgentSource, "id" | "workspaceId" | "updatedAt">> = {}): Source => ({ id, workspaceId, title: id, provider: "opencode", status: "closed", createdAt: "2026-09-29T09:00:00.000Z",
  updatedAt: at, lastUserMessageAt: new Date(Date.parse(at) - 60_000).toISOString(), requiresAttention: true, attentionReason: "finished", attentionTimestamp: at, pendingPermissions: [], ...changes });

/** The daemon's listing: Agents of closed workspaces too, unless `scope: "active"`; its live updates never say which is which. */
function daemon(agents: Source[], closed: Set<string>) {
  const requests: Array<{ scope?: string; attention: boolean; cursor?: string }> = [], state = { failScoped: false, pageSize: 200, onScoped: () => {} };
  let observer: Observer | null = null;
  const api: Required<AgentDirectoryApi> = {
    async list(options: AgentDirectoryListOptions) {
      requests.push({ ...(options.scope ? { scope: options.scope } : {}), attention: options.filter.requiresAttention === true, ...(options.page.cursor ? { cursor: options.page.cursor } : {}) });
      if (options.scope) { state.onScoped(); if (state.failScoped) throw new Error("invalid_request"); }
      const all = agents.filter(agent => (!options.scope || !closed.has(agent.workspaceId)) && (!options.filter.requiresAttention || agent.requiresAttention === true) && (options.filter.includeArchived || !agent.archivedAt));
      const from = Number(options.page.cursor ?? 0), size = Math.min(state.pageSize, options.page.limit), more = from + size < all.length;
      return { entries: all.slice(from, from + size).map(agent => ({ agent: { ...agent } })), pageInfo: { hasMore: more, nextCursor: more ? String(from + size) : null } };
    },
    async observe() { return { subscribe(next) { observer = next; next.snapshot({ entries: [] }); return () => { observer = null; }; }, async release() { observer = null; } }; },
  };
  return { api, requests, state, update(agent: Source) { const index = agents.findIndex(item => item.id === agent.id); if (index >= 0) agents[index] = agent; else agents.push(agent);
    observer?.update({ type: "agent_update", payload: { kind: "upsert", agent: { ...agent } } }); } };
}
type Store = ReturnType<typeof createAgentDirectory>;
async function withDirectory(api: AgentDirectoryApi, run: (store: Store) => Promise<void> | void, options: Partial<Parameters<typeof createAgentDirectory>[1]> = {}) {
  const store = createAgentDirectory(api, { includeArchived: false, notifyDelayMs: 0, ...options });
  try { store.start(); await store.refresh(); await run(store); } finally { store.stop(); }
}
const record = (store: Store, id: string) => store.getSnapshot().agents.find(agent => agent.id === id)!;
const waiting = (store: Store) => store.getSnapshot().agents.filter(agent => needsAttention(agent)).map(agent => agent.id).sort();

test("old unread sessions of closed workspaces need nobody; the one in an open workspace still does (issue #75)", async () => {
  const old = Array.from({ length: 10 }, (_, index) => unread(`old-${index}`, `gone-${index}`, OCTOBER));
  const host = daemon([...old, unread("real", "open", OCTOBER)], new Set(old.map(agent => agent.workspaceId)));
  await withDirectory(host.api, store => {
    assert.equal(store.getSnapshot().agents.length, 11, "they stay in the directory: 全部时间, search and their own detail still have them");
    assert.deepEqual(waiting(store), ["real"], "before: all 11");
    assert.deepEqual(store.getSnapshot().agents.filter(isUnreadCompletion).map(agent => agent.id), ["real"]);
    const gone = record(store, "old-0");
    assert.deepEqual([gone.status, sessionPhase(gone), acknowledgement(gone), gone.requiresAttention], ["completed", "done", null, true]);
    assert.deepEqual([withinRange(gone, "7d", NOW), withinRange(gone, "all", NOW)], [false, true], "before: an unread result passed every time range");
    assert.equal(withinRange(record(store, "real"), "7d", NOW), true, "an old result that does wait is still never hidden by the range");
    const rows = buildDashboardRows(store.getSnapshot().agents, { query: "", status: "all", view: "tree", sort: "attention", expanded: new Set(), readFilter: "all" }).rows;
    assert.deepEqual(groupDashboardRows(rows, agent => needsAttention(agent)).map(section => [section.group, section.threads]), [["attention", 1], ["recent", 10]]);
    assert.deepEqual(host.requests, [{ attention: true }, { scope: "active", attention: true }, { attention: false }], "one more request, for the attention queue alone");
  });
});

test("the sidebar badge counts by the same rule", async () => {
  const host = daemon([unread("gone", "closed", OCTOBER), unread("real", "open", RECENT)], new Set(["closed"]));
  const index = new AttentionIndex({ telemetry: async () => ({ agents: [], events: [], revision: "r", persistenceError: null }) as never, background: () => [], isLive: () => false,
    receipts: async () => ({ receipts: [], archiveOrigins: [] }), preferences: async () => ({ snoozes: [], settings: { childCompletions: false } }) }, { now: () => NOW });
  try {
    await index.attach({ agents: { list: async (options: AgentDirectoryListOptions & { subscribe?: object }) => options.subscribe
      ? { entries: [], pageInfo: { nextCursor: null, hasMore: false }, subscription: await host.api.observe(options) } : host.api.list(options) },
      observeEvents: () => ({ subscribe: () => () => {}, release: async () => {} }) } as never);
    const summary = await index.summary();
    assert.deepEqual([summary.count, summary.entries.map(entry => entry.agentId)], [1, ["real"]]);
  } finally { index.close(); }
});

test("another host's directory (所有主机) asks too; an archive view and a host with nothing unread ask nothing more", async () => {
  const closed = new Set(["closed"]), live = daemon([unread("gone", "closed", OCTOBER)], closed);
  await withDirectory(live.api, store => { assert.deepEqual(waiting(store), []); }, { reads: "live" });
  const quiet = daemon([unread("seen", "open", RECENT, { requiresAttention: false, attentionReason: null, attentionTimestamp: null })], closed);
  await withDirectory(quiet.api, () => { assert.deepEqual(quiet.requests.filter(request => request.scope), []); });
  const archives = daemon([unread("gone", "closed", OCTOBER)], closed);
  await withDirectory(archives.api, () => { assert.deepEqual(archives.requests.filter(request => request.scope), []); }, { includeArchived: true });
});

test("live updates keep what the last read found for the same result; a newer one counts until the next read has looked", async () => {
  const gone = unread("gone", "closed", OCTOBER), closed = new Set(["closed"]), host = daemon([gone], closed);
  await withDirectory(host.api, async store => {
    assert.deepEqual(waiting(store), []);
    host.update({ ...gone, title: "renamed", updatedAt: RECENT });
    assert.deepEqual([record(store, "gone").title, waiting(store)], ["renamed", []], "the same unread result: still nobody waits for it");
    // The user opened the workspace again and the Agent finished another turn: nothing may hide that, whatever was known before.
    closed.clear();
    host.update({ ...gone, status: "idle", lastUserMessageAt: "2026-12-23T09:30:00.000Z", attentionTimestamp: "2026-12-23T09:31:00.000Z", updatedAt: "2026-12-23T09:31:00.000Z" });
    assert.deepEqual(waiting(store), ["gone"]);
    await store.refresh();
    assert.deepEqual([waiting(store), record(store, "gone").workspaceClosed ?? false], [["gone"], false]);
  });
});

test("a workspace opened again brings its unread result back at the next read, and one closed later takes it away", async () => {
  const closed = new Set(["w"]), host = daemon([unread("agent", "w", RECENT)], closed);
  await withDirectory(host.api, async store => {
    assert.deepEqual(waiting(store), []);
    closed.clear(); await store.refresh();
    assert.deepEqual(waiting(store), ["agent"]);
    closed.add("w"); await store.refresh();
    assert.deepEqual(waiting(store), []);
  });
});

test("when Paseo does not say which workspaces are open, a session counts, and what an earlier read found stands", async () => {
  const closed = new Set(["closed"]), host = daemon([unread("gone", "closed", OCTOBER), unread("real", "open", RECENT)], closed);
  host.state.failScoped = true;
  await withDirectory(host.api, async store => {
    assert.deepEqual([waiting(store), store.getSnapshot().error], [["gone", "real"], null], "unknown never hides one, and is no failed read");
    host.state.failScoped = false; await store.refresh();
    assert.deepEqual(waiting(store), ["real"]);
    host.state.failScoped = true; await store.refresh();
    assert.deepEqual(waiting(store), ["real"]);
  });
});

test("a result that arrives while the open workspaces are read is not taken for a closed one's", async () => {
  const first = unread("first", "open", RECENT), host = daemon([first], new Set());
  const next = { ...first, lastUserMessageAt: "2026-12-23T09:40:00.000Z", attentionTimestamp: "2026-12-23T09:41:00.000Z", updatedAt: "2026-12-23T09:41:00.000Z" };
  await withDirectory(host.api, async store => {
    // Read in Paseo just before the scoped request, then finished again right after it: missing there, unread now.
    host.state.onScoped = () => { host.state.onScoped = () => {}; host.update({ ...first, requiresAttention: false, attentionReason: null, attentionTimestamp: null, updatedAt: "2026-12-23T09:39:00.000Z" }); setImmediate(() => host.update(next)); };
    await store.refresh(); await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(waiting(store), ["first"]);
  });
});

test("the open workspaces are read to the last page", async () => {
  const agents = Array.from({ length: 7 }, (_, index) => unread(`a${index}`, index === 6 ? "closed" : "open", RECENT)), host = daemon(agents, new Set(["closed"]));
  host.state.pageSize = 2;
  await withDirectory(host.api, store => {
    assert.deepEqual(waiting(store), ["a0", "a1", "a2", "a3", "a4", "a5"], "an Agent on a later page is not taken for a closed one's");
    assert.deepEqual(host.requests.filter(request => request.scope).map(request => request.cursor ?? null), [null, "2", "4"]);
  });
});

test("in a closed workspace nothing settled waits for you; a pending request and a running turn's live issue still do", () => {
  const stop: ObservedStop = { kind: "quota", at: OCTOBER, resetAt: null } as ObservedStop;
  const make = (changes: Parameters<typeof unread>[3], more: Partial<AgentRecord> = {}): AgentRecord => ({ ...normalizeAgent(unread("agent", "closed", OCTOBER, changes)), ...more });
  const settled: Array<[string, AgentRecord]> = [["a result", make({})], ["a failure", make({ status: "error", attentionReason: "error", lastError: "x" })],
    ["a question", make({}, { status: "idle" })], ["a stop", make({}, { stop })], ["a turn the host cut off", make({ requiresAttention: false, attentionReason: null, attentionTimestamp: null }, { stop: { ...stop, closedMidTurn: true } })]];
  for (const [what, agent] of settled) {
    const closed = { ...agent, workspaceClosed: true };
    assert.deepEqual([needsAttention(agent), withinRange(agent, "7d", NOW), acknowledgement(agent) !== null], [true, true, true], `${what} in an open workspace`);
    assert.deepEqual([needsAttention(closed), withinRange(closed, "7d", NOW), acknowledgement(closed), stopUnseen(closed)], [false, false, null, false], `${what} in a closed one`);
  }
  const pending = make({ status: "running", requiresAttention: false, attentionReason: null, attentionTimestamp: null, pendingPermissions: [{ id: "1", kind: "tool", name: "Bash" }] }, { workspaceClosed: true });
  assert.deepEqual([needsAttention(pending), withinRange(pending, "7d", NOW)], [true, true]);
  const looping = make({ status: "running" }, { workspaceClosed: true, issue: { kind: "looping", key: "k", since: RECENT, pattern: "same", tool: "Read", count: 6, toolRunning: false, evidence: [], seen: false } });
  assert.equal(needsAttention(looping), true);
});
