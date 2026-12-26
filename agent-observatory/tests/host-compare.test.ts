import assert from "node:assert/strict";
import test from "node:test";
import { compareHosts, groupCells, readProviders, readUsage, usageLines, usageSwitchedOff, type HostInventory } from "../shared/host-compare";
import { CHECKS, createHostInventories, RETRY_MAX_MS, RETRY_MS, type InventoryApi } from "../client/host-inventories";

// 所有主机 → 配置: what each host has, and where the hosts differ.
const inventory = (providers: unknown[]): HostInventory => ({ providers: { state: "ready", value: readProviders({ entries: providers }) }, usage: { state: "ready", value: [] } });
const settle = () => new Promise<void>(resolve => setImmediate(resolve));
const NOW = Date.parse("2026-12-25T12:00:00.000Z"), at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

test("reads keep ids and states; an answer without a list is an error, not an empty host", () => {
  assert.deepEqual(readProviders({ entries: [{ provider: "b", status: "ready" }, { provider: "a", label: "A", status: "ready", enabled: false }, { provider: "c", status: "new-status" }] }),
    [{ id: "a", label: "A", state: "disabled" }, { id: "b", label: "b", state: "ready" }, { id: "c", label: "c", state: "unavailable" }]);
  assert.throws(() => readProviders({}));
  assert.throws(() => readUsage(null));
});

test("usage is every account's fullest window, fullest first; a window reset since the reading never counts as full", () => {
  const usage = readUsage({ providers: [
    { providerId: "a", displayName: "A", status: "available", windows: [{ id: "s", label: "Session", usedPct: 10 }, { id: "w", label: "Week", remainingPct: 20 }] },
    { providerId: "b", status: "error", windows: [{ id: "s", usedPct: 99 }] },
    { providerId: "c", status: "available", windows: [{ id: "s", label: "Session", usedPct: 90, resetsAt: at(30) }, { id: "none", label: "No share" }] },
    { providerId: "d", status: "available", windows: [{ id: "s", usedPct: 100, resetsAt: at(-1) }] },
    { providerId: "e", status: "available", windows: [{ id: "s", usedPct: 100, resetsAt: at(-1) }, { id: "w", usedPct: 5, resetsAt: at(600) }] },
  ] });
  const lines = (now: number) => usageLines(usage, now).map(line => [line.provider, line.window.id, line.window.usedPct, line.reset]);
  assert.deepEqual(lines(NOW), [["c", "s", 90, false], ["A", "w", 80, false], ["e", "w", 5, false], ["d", "s", 100, true]]);
  // The view stays open past the reset of c's window.
  assert.deepEqual(lines(NOW + 31 * 60_000), [["A", "w", 80, false], ["e", "w", 5, false], ["d", "s", 100, true], ["c", "s", 90, true]]);
});

test("an account's e-mail address is never shown: left out, and masked where one source lists several accounts", () => {
  const row = (providerId: string, displayName: string) => ({ providerId, displayName, status: "available", windows: [{ id: "s", usedPct: 1 }] });
  assert.deepEqual(readUsage({ providers: [row("claude", "Claude (alice@example.com)"), row("codex", "Codex (alice@example.com)"), row("codex", "Codex (bob@example.org)")] }).map(item => item.provider),
    ["Claude", "Codex (a***@e***)", "Codex (b***@e***)"]);
});

test("differences are between hosts that could be read; an unread host or a provider still loading is unknown, never missing", () => {
  const claude = { provider: "claude", status: "ready" }, opencode = { provider: "opencode", status: "ready" };
  const result = compareHosts(["one", "two", "gone", "failed"], new Map([
    ["one", inventory([claude, opencode, { provider: "codex", status: "ready" }, { provider: "pi", status: "ready" }])],
    ["two", inventory([claude, { provider: "codex", status: "loading" }, { provider: "pi", status: "ready", enabled: false }])],
    ["failed", { providers: { state: "failed", error: "no" }, usage: { state: "loading" } } satisfies HostInventory],
  ]));
  assert.equal(result.known, 2);
  assert.deepEqual(result.rows.map(row => [row.id, row.cells, row.differs]), [
    ["opencode", ["ready", "missing", "unknown", "unknown"], true],
    ["pi", ["ready", "disabled", "unknown", "unknown"], true],
    ["claude", ["ready", "ready", "unknown", "unknown"], false],
    ["codex", ["ready", "unknown", "unknown", "unknown"], false],
  ]);
  assert.deepEqual(groupCells(result.rows[0]!.cells, ["missing", "ready", "unknown"]), [{ cell: "missing", hosts: [1] }, { cell: "ready", hosts: [0] }, { cell: "unknown", hosts: [2, 3] }]);
});

/** A host that answers; `failing` names the reads that throw. */
function fakeApi(status: () => string = () => "ready", failing: Partial<Record<"snapshot" | "usage", string>> = {}) {
  const calls = { snapshot: 0, usage: 0 };
  const api: InventoryApi = { providers: {
    snapshot: async () => { calls.snapshot++; if (failing.snapshot) throw new Error(failing.snapshot); return { entries: [{ provider: "claude", status: status() }] }; },
    listUsage: async () => { calls.usage++; if (failing.usage) throw new Error(failing.usage); return { providers: [] }; },
  } };
  return { api, calls, failing };
}
/** Timers run by hand: `waits` are the pending ones' delays, `fire` runs the first. */
function fakeTimers() {
  const pending: Array<{ task: () => void; ms: number }> = [];
  return {
    later: (task: () => void, ms: number) => { const timer = { task, ms }; pending.push(timer); return () => { const index = pending.indexOf(timer); if (index >= 0) pending.splice(index, 1); }; },
    waits: () => pending.map(timer => timer.ms),
    async fire() { pending.shift()!.task(); await settle(); },
  };
}

test("each host is read once while its API stays the same, and released hosts are forgotten", async () => {
  const one = fakeApi();
  const store = createHostInventories({ client: id => { if (id === "gone") throw new Error("Paseo host is disconnected"); return one.api; }, later: fakeTimers().later });
  store.sync(["one", "gone"]);
  store.sync(["one", "gone"]);
  await settle();
  assert.deepEqual(one.calls, { snapshot: 1, usage: 1 });
  assert.equal(store.getSnapshot().get("one")!.providers.state, "ready");
  assert.deepEqual(store.getSnapshot().get("gone")!.providers, { state: "failed", error: "Paseo host is disconnected" });
  store.refresh();
  await settle();
  assert.equal(one.calls.snapshot, 2);
  store.sync([]);
  assert.equal(store.getSnapshot().size, 0);
});

test("a part that could not be read is read again by itself, later each time, and the part that was read is left alone", async () => {
  const host = fakeApi(undefined, { usage: "no answer" }), timers = fakeTimers();
  const store = createHostInventories({ client: () => host.api, later: timers.later });
  store.sync(["one"]);
  await settle();
  const waits: number[] = [];
  for (let index = 0; index < 8; index++) { assert.equal(timers.waits().length, 1); waits.push(timers.waits()[0]!); await timers.fire(); }
  assert.deepEqual(waits, [1, 2, 4, 8, 16].map(times => times * RETRY_MS).concat([RETRY_MAX_MS, RETRY_MAX_MS, RETRY_MAX_MS]));
  assert.deepEqual(host.calls, { snapshot: 1, usage: 9 });
  assert.equal(store.getSnapshot().get("one")!.usage.state, "failed");
  // It answers again: shown, and not asked any more.
  host.failing.usage = undefined;
  await timers.fire();
  assert.deepEqual(store.getSnapshot().get("one")!.usage, { state: "ready", value: [] });
  assert.deepEqual(timers.waits(), []);
  assert.deepEqual(host.calls, { snapshot: 1, usage: 10 });
  // Providers alone recover the same way; a manual refresh starts the waits over, and a released host is not asked again.
  host.failing.snapshot = "no answer";
  store.refresh();
  await settle();
  await timers.fire();
  assert.deepEqual(timers.waits(), [2 * RETRY_MS]);
  store.refresh();
  await settle();
  assert.deepEqual(timers.waits(), [RETRY_MS]);
  assert.deepEqual(host.calls, { snapshot: 4, usage: 12 });
  store.sync([]);
  assert.deepEqual(timers.waits(), []);
});

test("a host whose usage is switched off says so and is not asked again; another refusal is a failed read", async () => {
  // As the app's client words it (Paseo 0.18.1 and 0.22.4).
  const host = fakeApi(undefined, { usage: "Usage is off on this host. requestType=provider.usage.list.request code=provider_usage_list_failed" }), timers = fakeTimers();
  const store = createHostInventories({ client: () => host.api, later: timers.later });
  store.sync(["one"]);
  await settle();
  assert.deepEqual(store.getSnapshot().get("one")!.usage, { state: "ready", value: "off" });
  assert.deepEqual(timers.waits(), []);
  assert.equal(usageSwitchedOff(new Error("Failed to list provider usage: Plugin runtime is unavailable requestType=provider.usage.list.request code=provider_usage_list_failed")), false);
});

test("a new API for a host is read in full, through the new one only, and what was read stays until it answers", async () => {
  const before = fakeApi(), after = fakeApi(() => "error"), timers = fakeTimers();
  let lent: InventoryApi | null = null;
  const store = createHostInventories({ client: () => { if (!lent) throw new Error("Paseo host is disconnected"); return lent; }, later: timers.later });
  const state = () => { const read = store.getSnapshot().get("one")!.providers; return read.state === "ready" ? read.value.map(item => item.state) : read.state; };
  store.sync(["one"]);
  await settle();
  assert.equal(state(), "failed");
  // The app lends it by the time of the first retry: everything is read, not only the part whose turn it was.
  lent = before.api;
  await timers.fire();
  assert.deepEqual(state(), ["ready"]);
  assert.deepEqual([before.calls, timers.waits()], [{ snapshot: 1, usage: 1 }, []]);
  // The app switched the connection.
  lent = after.api;
  store.sync(["one"]);
  assert.deepEqual(state(), ["ready"]);
  await settle();
  assert.deepEqual(state(), ["error"]);
  store.refresh();
  await settle();
  assert.deepEqual([before.calls, after.calls], [{ snapshot: 1, usage: 1 }, { snapshot: 2, usage: 2 }]);
});

test("providers still loading are read again a few times, and not after the host is released", async () => {
  const host = fakeApi(() => "loading"), timers = fakeTimers();
  const store = createHostInventories({ client: () => host.api, later: timers.later });
  store.sync(["one"]);
  await settle();
  for (let index = 0; index < CHECKS; index++) await timers.fire();
  assert.deepEqual(timers.waits(), []);
  assert.deepEqual(host.calls, { snapshot: CHECKS + 1, usage: 1 });
  store.refresh();
  await settle();
  assert.equal(timers.waits().length, 1);
  store.sync([]);
  assert.deepEqual(timers.waits(), []);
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
