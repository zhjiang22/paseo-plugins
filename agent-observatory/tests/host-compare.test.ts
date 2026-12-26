import assert from "node:assert/strict";
import test from "node:test";
import { compareHosts, groupCells, readPlugins, readProviders, readUsage, type HostInventory } from "../shared/host-compare";
import { CHECKS, createHostInventories, type InventoryApi } from "../client/host-inventories";

// 所有主机 → 配置: what each host has, and where the hosts differ.
const inventory = (providers: unknown[], plugins: Record<string, unknown>): HostInventory => ({
  providers: { state: "ready", value: readProviders({ entries: providers }) },
  plugins: { state: "ready", value: readPlugins({ config: { plugins } }) },
  usage: { state: "ready", value: [] },
});
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

test("reads keep ids, states and the fullest usage window; an answer without a list is an error, not an empty host", () => {
  assert.deepEqual(readProviders({ entries: [{ provider: "b", status: "ready" }, { provider: "a", label: "A", status: "ready", enabled: false }, { provider: "c", status: "new-status" }] }),
    [{ id: "a", label: "A", state: "disabled" }, { id: "b", label: "b", state: "ready" }, { id: "c", label: "c", state: "unavailable" }]);
  const plugins = readPlugins({ config: { plugins: { two: { source: "directory", path: "/srv/two", enabled: false }, one: { source: "directory", path: "/srv/one" } }, providers: { claude: { env: { ANTHROPIC_API_KEY: "QX7-key" } } } } });
  assert.deepEqual(plugins, [{ id: "one", on: true }, { id: "two", on: false }]);
  assert.deepEqual(readPlugins({ config: { pluginsEnabled: false, plugins: { one: {} } } }), [{ id: "one", on: false }]);
  assert.deepEqual(readUsage({ providers: [
    { providerId: "a", displayName: "A", status: "available", windows: [{ id: "s", label: "Session", usedPct: 10 }, { id: "w", label: "Week", remainingPct: 20 }] },
    { providerId: "b", status: "error", windows: [{ id: "s", usedPct: 99 }] },
    { providerId: "c", status: "available", windows: [{ id: "s", label: "Session", usedPct: 90 }] },
  ] }).map(line => [line.provider, line.window, line.usedPct]), [["c", "s", 90], ["A", "w", 80]]);
  assert.throws(() => readProviders({}));
  assert.throws(() => readPlugins({ config: {} }));
  assert.throws(() => readUsage(null));
});

test("differences are between hosts that could be read; an unread host or a provider still loading is unknown, never missing", () => {
  const claude = { provider: "claude", status: "ready" };
  const result = compareHosts(["one", "two", "gone", "failed"], new Map([
    ["one", inventory([claude, { provider: "codex", status: "ready" }], { notes: {}, ferry: {} })],
    ["two", inventory([claude, { provider: "codex", status: "loading" }], { notes: { enabled: false } })],
    ["failed", { providers: { state: "failed", error: "no" }, plugins: { state: "loading" }, usage: { state: "loading" } }],
  ]));
  assert.equal(result.providers.known, 2);
  assert.deepEqual(result.providers.rows.map(row => [row.id, row.cells, row.differs]), [
    ["claude", ["ready", "ready", "unknown", "unknown"], false],
    ["codex", ["ready", "unknown", "unknown", "unknown"], false],
  ]);
  assert.deepEqual(result.plugins.rows.map(row => [row.id, row.cells, row.differs]), [
    ["ferry", ["on", "missing", "unknown", "unknown"], true],
    ["notes", ["on", "off", "unknown", "unknown"], true],
  ]);
  assert.deepEqual(groupCells(result.plugins.rows[0]!.cells, ["missing", "on", "unknown"]), [{ cell: "missing", hosts: [1] }, { cell: "on", hosts: [0] }, { cell: "unknown", hosts: [2, 3] }]);
});

function fakeApi(status: () => string = () => "ready") {
  const calls = { snapshot: 0, usage: 0, config: 0 };
  const api: InventoryApi = {
    providers: { snapshot: async () => { calls.snapshot++; return { entries: [{ provider: "claude", status: status() }] }; }, listUsage: async () => { calls.usage++; return { providers: [] }; } },
    config: { get: async () => { calls.config++; throw new Error("not allowed"); } },
  };
  return { api, calls };
}

test("each host is read once while its API stays the same; one failed read leaves the others, and released hosts are forgotten", async () => {
  const one = fakeApi();
  const store = createHostInventories({ client: id => { if (id === "gone") throw new Error("Paseo host is disconnected"); return one.api; } });
  store.sync(["one", "gone"]);
  store.sync(["one", "gone"]);
  await settle();
  assert.deepEqual(one.calls, { snapshot: 1, usage: 1, config: 1 });
  const read = store.getSnapshot().get("one")!;
  assert.equal(read.providers.state, "ready");
  assert.deepEqual(read.plugins, { state: "failed", error: "not allowed" });
  assert.equal(store.getSnapshot().get("gone")!.providers.state, "failed");
  store.refresh();
  await settle();
  assert.equal(one.calls.snapshot, 2);
  store.sync([]);
  assert.equal(store.getSnapshot().size, 0);
});

test("providers still loading are read again a few times, and not after the host is released", async () => {
  const host = fakeApi(() => "loading"), timers: Array<() => void> = [];
  let cancelled = 0;
  const store = createHostInventories({ client: () => host.api, later: task => { timers.push(task); return () => { cancelled++; }; } });
  store.sync(["one"]);
  for (let index = 0; index <= CHECKS; index++) { await settle(); timers.shift()?.(); }
  await settle();
  assert.equal(host.calls.snapshot, CHECKS + 1);
  store.refresh();
  await settle();
  store.sync([]);
  assert.equal(cancelled, 1);
});

test("an answer that arrives after a later read was started is ignored", async () => {
  const waiting: Array<(value: unknown) => void> = [], { api } = fakeApi();
  api.providers.snapshot = () => new Promise(resolve => { waiting.push(resolve); });
  const store = createHostInventories({ client: () => api, later: () => () => {} });
  const seen = () => { const read = store.getSnapshot().get("one")!.providers; return read.state === "ready" ? read.value.map(item => item.state) : read.state; };
  store.sync(["one"]);
  store.refresh();
  waiting[1]!({ entries: [{ provider: "claude", status: "ready" }] });
  await settle();
  waiting[0]!({ entries: [{ provider: "claude", status: "error" }] });
  await settle();
  assert.deepEqual(seen(), ["ready"]);
});
