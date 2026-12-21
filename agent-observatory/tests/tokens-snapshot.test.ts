import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { emptyTokenCounts, MAX_TOKEN_ROOTS, TOKEN_SOURCES, TOKEN_UNMATCHED, tokenResponseSchema, tokenSnapshotSchema, tokenTotal, type TokenSnapshot } from "../shared/tokens";
import { StatsDirectory } from "../server/stats-directory";
import type { StatsDirectoryAgent } from "../server/stats-types";
import { addCall, binSpeed, emptyData, noteThread, pruneData, rootSession, settleCall, speedBin } from "../server/tokens/data";
import { buildTokenSnapshot } from "../server/tokens/snapshot";
import { DAY, type LedgerCall } from "../server/tokens/types";

const now = Date.parse("2026-09-23T20:00:00.000Z");
const coverage: TokenSnapshot["coverage"] = { earliestAt: null, latestAt: null,
  backfill: { done: true, files: 0, filesDone: 0, bytes: 0, bytesDone: 0 }, roots: [] };
function call(key: string, at = now - 1000, patch: Partial<LedgerCall> = {}): LedgerCall {
  return { key, source: "claude", sessionId: "session", cwd: "/work/project", at, start: at - 1000, model: "claude-sonnet",
    input: 10, cacheWrite: 20, cacheRead: 30, output: 100, reasoning: 0, subagent: false, ...patch };
}
function agent(id: string, patch: Partial<StatsDirectoryAgent> = {}): StatsDirectoryAgent {
  return { id, createdAt: "2026-09-01T00:00:00.000Z", provider: "claude", model: null, parentAgentId: null, projectKey: "named-project",
    projectName: "观测项目", status: "idle", archivedAt: null, title: "观测会话", requiresAttention: false, attentionReason: null,
    pendingPermissions: 0, activeTurn: false, contextUsed: null, contextMax: null, sessionId: "session", cwd: "/work/project", ...patch };
}

test("token snapshot has complete empty local days and nullable records", () => {
  const result = tokenSnapshotSchema.parse(buildTokenSnapshot(emptyData(), { range: "7d", utcOffsetMinutes: 480 }, now, new StatsDirectory(), coverage));
  assert.equal(result.from, "2026-09-18"); assert.equal(result.to, "2026-09-24"); assert.equal(result.daily.length, 7);
  assert.deepEqual(result.totals, emptyTokenCounts()); assert.deepEqual(result.previous, emptyTokenCounts());
  assert.deepEqual(result.records, { peakDay: null, fastest: null, biggest: null }); assert.deepEqual(result.speed, { p50: null, p90: null });
  assert.equal(result.paseoShare, null); assert.deepEqual(result.hours, Array(24).fill(0));
});

test("token snapshot shifts UTC buckets into local days and hours", () => {
  const data = emptyData();
  addCall(data, call("before", Date.parse("2026-09-23T15:59:00Z")), null, now);
  addCall(data, call("after", Date.parse("2026-09-23T16:01:00Z"), { output: 200 }), null, now);
  const directory = new StatsDirectory();
  const utc = buildTokenSnapshot(data, { range: "7d", utcOffsetMinutes: 0 }, now, directory, coverage);
  const east = tokenSnapshotSchema.parse(buildTokenSnapshot(data, { range: "7d", utcOffsetMinutes: 480 }, now, directory, coverage));
  assert.equal(utc.daily.at(-1)?.calls, 2); assert.equal(east.daily.at(-2)?.calls, 1); assert.equal(east.daily.at(-1)?.calls, 1);
  assert.equal(utc.to, "2026-09-23"); assert.equal(east.to, "2026-09-24"); assert.equal(east.hours[23], 160); assert.equal(east.hours[0], 260);
  for (const utcOffsetMinutes of [-840, -210, 330, 840]) tokenSnapshotSchema.parse(buildTokenSnapshot(data, { range: "7d", utcOffsetMinutes }, now, directory, coverage));
});

test("previous period includes old daily storage and allTime uses retained 400 days", () => {
  const data = emptyData();
  for (const daysAgo of [0, 89, 90, 91, 92, 179, 180, 399, 400]) addCall(data, call(`old-${daysAgo}`, now - daysAgo * DAY), null, now);
  pruneData(data, now);
  const result = tokenSnapshotSchema.parse(buildTokenSnapshot(data, { range: "90d", utcOffsetMinutes: 0 }, now, new StatsDirectory(), coverage));
  assert.equal(result.totals.calls, 2); assert.equal(result.previous.calls, 4); assert.equal(result.allTime.calls, 8);
  assert.equal(result.daily[0].calls, 1); assert.equal(result.daily.at(-1)?.calls, 1); assert.equal(result.from, "2026-06-26");
});

test("breakdowns union sessions, merge exact cwd matches, and retain range-local session models", () => {
  const data = emptyData(), directory = new StatsDirectory();
  directory.agents = [agent("paseo", { archivedAt: "2026-09-23T10:00:00Z" }), agent("nearby", { cwd: "/work/project-extra", projectName: "别的项目", sessionId: "unused" })];
  addCall(data, call("one", now - 1000, { model: "gpt-5.5", output: 800, subagent: true }), null, now);
  addCall(data, call("two", now - 2000, { model: "claude-sonnet", output: 100 }), null, now);
  addCall(data, call("three", now - 3000, { model: "claude-sonnet", output: 100 }), null, now);
  addCall(data, call("other", now - 4000, { source: "codex", sessionId: "other", cwd: "/work/project/child", model: "gpt-5.5", output: 500 }), null, now);
  addCall(data, call("older", now - 20 * DAY, { model: "older-model", output: 10000 }), null, now);
  const result = tokenSnapshotSchema.parse(buildTokenSnapshot(data, { range: "7d", utcOffsetMinutes: 0 }, now, directory, coverage));
  assert.equal(result.models.find(row => row.key === "gpt-5.5")?.vendor, "openai"); assert.equal(result.models.find(row => row.key === "gpt-5.5")?.sessions, 2);
  assert.equal(result.models.find(row => row.key === "claude-sonnet")?.sessions, 1); assert.equal(result.sources.find(row => row.key === "claude")?.sessions, 1);
  assert.equal(result.projects.find(row => row.key === "named-project")?.label, "观测项目"); assert.equal(result.projects.find(row => row.label === "child")?.sessions, 1);
  const session = result.sessions[0]; assert.equal(session.agentId, "paseo"); assert.equal(session.title, "观测会话"); assert.equal(session.model, "claude-sonnet");
  assert.equal(session.subagentCalls, 1); assert.equal(session.calls, 3); assert.equal(session.firstAt, new Date(now - 3000).toISOString());
  assert.equal(result.paseoShare, 1180 / 1740); assert.equal(result.totals.calls, 4); assert.equal(result.allTime.calls, 5);
});

test("other rows conserve token counts and count a session only once across omitted models", () => {
  const data = emptyData();
  for (let i = 0; i < 30; i++) addCall(data, call(`call-${i}`, now - 1000 - i, { model: `model-${String(i).padStart(2, "0")}`, cwd: `/work/project-${i}`, output: 3000 - i * 90 }), null, now);
  const result = buildTokenSnapshot(data, { range: "7d", utcOffsetMinutes: 0 }, now, new StatsDirectory(), coverage);
  for (const rows of [result.models, result.projects]) {
    assert.equal(rows.length, 24); assert.equal(rows.at(-1)?.key, "__other__"); assert.equal(rows.at(-1)?.label, "其他");
    assert.equal(rows.at(-1)?.sessions, 1); assert.equal(rows.at(-1)?.calls, 7); assert.equal(rows.reduce((sum, row) => sum + tokenTotal(row), 0), tokenTotal(result.totals));
  }
  assert.equal(result.sessions.length, 1); assert.equal(result.sessions[0].calls, 30);
});

test("fastest and speed percentiles share eligibility while biggest considers all calls", () => {
  const data = emptyData();
  for (let i = 1; i <= 10; i++) addCall(data, call(`speed-${i}`, now - i * 10000, { output: i * 100, start: now - i * 10000 - 1000 }), null, now);
  addCall(data, call("unknown-start", now - 1, { output: 9000, start: null }), null, now);
  addCall(data, call("short", now - 2, { output: 2000, start: now - 102 }), null, now);
  addCall(data, call("little", now - 3, { output: 99, start: now - 1003 }), null, now);
  addCall(data, call("old-fastest", now - 20 * DAY, { output: 20000, start: now - 20 * DAY - 1000 }), null, now);
  const result = buildTokenSnapshot(data, { range: "7d", utcOffsetMinutes: 0 }, now, new StatsDirectory(), coverage);
  assert.equal(result.records.fastest?.tps, 1000); assert.equal(result.records.biggest?.output, 9000);
  assert.equal(result.speed.p50, binSpeed(speedBin(500))); assert.equal(result.speed.p90, binSpeed(speedBin(900)));
  assert.equal(result.records.peakDay?.day, "2026-09-23");
});

test("最长的一次输出 is one model call's output: never a Grok turn record, nor any record of several calls (r3-F5)", () => {
  const data = emptyData(), at = (ms: number) => new Date(ms).toISOString();
  addCall(data, call("single", now - 5000, { output: 30_000 }), null, now);
  // A Grok turn of six model calls: its output is the six together, more than any one of them wrote.
  addCall(data, call("grok-turn", now - 4000, { source: "grok", sessionId: "grok-session", model: "grok-test", start: null, output: 50_000, calls: 6 }), null, now);
  // usage.json sums each turn per model even where it counts one call; and several calls are not one from any source.
  addCall(data, call("grok-one", now - 3000, { source: "grok", sessionId: "grok-session", model: "grok-test", start: null, output: 60_000 }), null, now);
  addCall(data, call("several", now - 2000, { source: "pi", model: "pi-test", output: 70_000, calls: 2 }), null, now);
  const read = () => buildTokenSnapshot(data, { range: "7d", utcOffsetMinutes: 0 }, now, new StatsDirectory(), coverage);
  assert.deepEqual(read().records.biggest, { output: 30_000, model: "claude-sonnet", at: at(now - 5000) });
  // Settled calls keep their own records: the same rule holds there.
  for (const key of ["single", "grok-turn", "grok-one", "several"]) settleCall(data, data.mutable.get(key)!, now);
  assert.deepEqual(read().records.biggest, { output: 30_000, model: "claude-sonnet", at: at(now - 5000) });
  assert.equal(read().totals.calls, 1 + 6 + 1 + 2, "they still count everywhere else");
});

test("snapshot is independent from mutable storage and directory records", () => {
  const data = emptyData(), directory = new StatsDirectory(); directory.agents = [agent("one")]; addCall(data, call("one"), null, now);
  const before = JSON.stringify([...data.hours.values()]);
  const first = buildTokenSnapshot(data, { range: "7d", utcOffsetMinutes: 0 }, now, directory, coverage);
  assert.deepEqual(first, buildTokenSnapshot(data, { range: "7d", utcOffsetMinutes: 0 }, now, directory, coverage));
  first.totals.calls++; first.daily.at(-1)!.calls++; first.sessions[0].calls++; first.models[0].calls++; first.coverage.backfill.files++;
  assert.equal(JSON.stringify([...data.hours.values()]), before); assert.equal(coverage.backfill.files, 0);
});

test("90-day snapshot keeps worst-case Unicode metadata below 60 KB without losing breakdown totals", context => {
  const data = emptyData(), directory = new StatsDirectory(); directory.loaded = true;
  for (let i = 0; i < 2000; i++) {
    const id = `${String(i).padStart(4, "0")}${"会".repeat(250)}`, cwd = `/work/${"项".repeat(240)}-${i % 60}`;
    // Every fourth session has no agent (未关联会话); providers carry 1,000-character ids.
    if (i % 4) directory.agents.push(agent(id, { sessionId: id, cwd, title: "标".repeat(240), projectKey: `${"键".repeat(1000)}-${i % 60}`, projectName: "目".repeat(240), provider: `${"供".repeat(1000)}-${i % 60}` }));
    addCall(data, call(`fixture-${i}`, now - i % 90 * DAY - i, { sessionId: id, cwd, model: `${"模".repeat(240)}-${i % 60}`,
      source: TOKEN_SOURCES[i % TOKEN_SOURCES.length]!, input: 123456789, cacheRead: 987654321, output: 99999999 }), null, now);
  }
  const roots: TokenSnapshot["coverage"]["roots"] = Array.from({ length: MAX_TOKEN_ROOTS }, (_, index) => ({ source: TOKEN_SOURCES[index % TOKEN_SOURCES.length]!, path: "/" + "路".repeat(1023), files: 5000, error: "错".repeat(240) }));
  const result = tokenSnapshotSchema.parse(buildTokenSnapshot(data, { range: "90d", utcOffsetMinutes: 480 }, now, directory, { ...coverage, roots }));
  const bytes = Buffer.byteLength(JSON.stringify(result)); context.diagnostic(`Worst-case token snapshot: ${bytes} bytes, ${result.sessions.length} sessions, ${result.models.length} model rows.`);
  assert.ok(bytes < 60_000); assert.equal(result.daily.length, 90); assert.ok(result.sessions.length <= 20); assert.ok(result.sessions.length >= 5);
  assert.equal(result.coverage.roots.length, MAX_TOKEN_ROOTS, "the payload budget must not hide monitored roots");
  assert.equal(result.sources.length, TOKEN_SOURCES.length, "every harness remains represented");
  assert.ok(result.sessions.every(row => row.agentId === null || directory.agents.some(entry => entry.id === row.agentId)));
  assert.ok(result.providers!.every(row => row.key !== TOKEN_UNMATCHED), "every session's source names its provider, so nothing stays unmatched");
  for (const rows of [result.models, result.projects, result.sources, result.providers!]) assert.equal(rows.reduce((sum, row) => sum + tokenTotal(row), 0), tokenTotal(result.totals));
});

test("Provider 用量 ranks sessions by their agent's provider, tells providers sharing one log folder apart and folds terminal runs into their harness's row", () => {
  const data = emptyData(), directory = new StatsDirectory(); directory.loaded = true;
  directory.agents = [agent("team", { provider: "claude-team", sessionId: "s-team" }), agent("relay", { provider: "claude-relay", sessionId: "s-relay" }),
    agent("gateway", { provider: "codex-gateway", sessionId: "s-codex" }), agent("idle", { provider: "claude-idle", sessionId: "never-logged" })];
  // Both Claude providers write to the same ~/.claude: one log source, two providers.
  addCall(data, call("t1", now - 1000, { sessionId: "s-team", model: "claude-sonnet", output: 100 }), null, now);
  addCall(data, call("t2", now - 2000, { sessionId: "s-team", model: "claude-sonnet", output: 100 }), null, now);
  addCall(data, call("r1", now - 3000, { sessionId: "s-relay", model: "claude-opus", output: 5000 }), null, now);
  addCall(data, call("c1", now - 4000, { source: "codex", sessionId: "s-codex", model: "gpt-5.5", output: 900 }), null, now);
  // A terminal run with no Agent behind it lands in the row its own source names.
  addCall(data, call("x1", now - 5000, { sessionId: "terminal-run", output: 300 }), null, now);
  const result = tokenSnapshotSchema.parse(buildTokenSnapshot(data, { range: "7d", utcOffsetMinutes: 0 }, now, directory, coverage));
  assert.equal(result.sources.length, 2, "by log source the two Claude providers are one row");
  assert.deepEqual(result.providers!.map(row => [row.key, row.label, row.vendor, row.calls, row.sessions]), [
    ["claude-relay", "claude-relay", "anthropic", 1, 1], ["codex-gateway", "codex-gateway", "openai", 1, 1], ["claude", "Claude Code", "anthropic", 1, 1],
    ["claude-team", "claude-team", "anthropic", 2, 1]]);
  assert.equal(result.providers!.reduce((sum, row) => sum + tokenTotal(row), 0), tokenTotal(result.totals));
  // Until the agent directory has been read every session would look unmatched: no rows at all.
  assert.equal(buildTokenSnapshot(data, { range: "7d", utcOffsetMinutes: 0 }, now, new StatsDirectory(), coverage).providers, undefined);
});

test("a terminal run of a configured harness falls back to the provider named by its source, behind any owner claim", () => {
  const data = emptyData(), directory = new StatsDirectory(); directory.loaded = true;
  // An omp session run directly in a terminal: no Agent, no provider root — the source is still the harness's name.
  addCall(data, call("omp-terminal", now - 1000, { source: "omp", sessionId: "terminal-omp", model: "glm-5.3-flash", output: 44_000 }), null, now);
  // A custom provider root's own claim outranks the source fallback (the root recorded the session as its own).
  addCall(data, call("relay", now - 2000, { source: "omp", sessionId: "relayed", model: "glm-5.3-flash", output: 500 }), null, now);
  const owners = new Map([["omp:relayed", "my-relay"]]);
  const result = tokenSnapshotSchema.parse(buildTokenSnapshot(data, { range: "7d", utcOffsetMinutes: 0 }, now, directory, coverage, owners));
  // The pure-fallback row carries the harness's own display name; the owner-claimed row keeps its provider id.
  assert.deepEqual(result.providers!.map(row => [row.key, row.label, row.vendor, row.calls]), [
    ["omp", "oh-my-pi", "zhipu", 1], ["my-relay", "my-relay", "zhipu", 1]]);
});

test("an owners claim or an agent attribution shields a provider row from the source-name relabel", () => {
  const data = emptyData(), directory = new StatsDirectory(); directory.loaded = true;
  // Agents whose provider id IS a source id: their rows must keep the provider id even when source fallback feeds them too.
  directory.agents = [agent("claude-agent", { provider: "claude", sessionId: "claude-agent-session" }), agent("omp-agent", { provider: "omp", sessionId: "omp-agent-session" })];
  addCall(data, call("ca", now - 3000, { sessionId: "claude-agent-session", output: 100 }), null, now);
  addCall(data, call("cf", now - 2000, { sessionId: "claude-terminal", output: 50 }), null, now);
  addCall(data, call("oa", now - 2500, { source: "omp", sessionId: "omp-agent-session", output: 200 }), null, now);
  addCall(data, call("of", now - 1500, { source: "omp", sessionId: "omp-terminal", output: 60 }), null, now);
  // A custom provider whose id equals a source id claims its own session: the claim is not a source fallback.
  addCall(data, call("cr", now - 1000, { source: "codex", sessionId: "codex-relayed", output: 40 }), null, now);
  const owners = new Map([["codex:codex-relayed", "codex"]]);
  const result = tokenSnapshotSchema.parse(buildTokenSnapshot(data, { range: "7d", utcOffsetMinutes: 0 }, now, directory, coverage, owners));
  assert.deepEqual(result.providers!.map(row => [row.key, row.label, row.calls]), [
    ["omp", "omp", 2], ["claude", "claude", 2], ["codex", "codex", 1]]);
});

test("an owner-claimed provider keeps its id when the same row also receives source fallback, in either order", () => {
  for (const claimedFirst of [false, true]) {
    const data = emptyData(), directory = new StatsDirectory(); directory.loaded = true;
    for (const sessionId of claimedFirst ? ["claimed", "terminal"] : ["terminal", "claimed"]) {
      addCall(data, call(sessionId, now - 1000, { source: "omp", sessionId, model: "glm-5.3-flash" }), null, now);
    }
    const owners = new Map([["omp:claimed", "omp"]]);
    const result = tokenSnapshotSchema.parse(buildTokenSnapshot(data, { range: "7d", utcOffsetMinutes: 0 }, now, directory, coverage, owners));
    assert.deepEqual(result.providers!.map(row => [row.key, row.label, row.calls]), [["omp", "omp", 2]]);
    assert.equal(result.providers!.reduce((sum, row) => sum + tokenTotal(row), 0), tokenTotal(result.totals));
  }
});

test("Provider 用量 splits one provider's models and exposes each token component for shares", () => {
  const data = emptyData(), directory = new StatsDirectory(); directory.loaded = true;
  directory.agents = [agent("split-agent", { provider: "claude-team", sessionId: "split-session" })];
  // Two models in one Paseo provider. 新增输入 = input + cacheWrite; 缓存命中 = cacheRead; 输出 = output.
  addCall(data, call("split-opus", now - 2000, { sessionId: "split-session", model: "claude-opus", input: 10, cacheWrite: 30, cacheRead: 40, output: 100 }), null, now);
  addCall(data, call("split-sonnet", now - 1000, { sessionId: "split-session", model: "claude-sonnet", input: 20, cacheWrite: 60, cacheRead: 80, output: 500 }), null, now);
  const result = tokenSnapshotSchema.parse(buildTokenSnapshot(data, { range: "7d", utcOffsetMinutes: 0 }, now, directory, coverage));
  const provider = result.providers!.find(row => row.key === "claude-team")!;
  // Ranked by total tokens (input + cacheWrite + cacheRead + output): 660 for sonnet, 180 for opus.
  assert.deepEqual(provider.models.map(model => model.key), ["claude-sonnet", "claude-opus"]);
  const opus = provider.models.find(model => model.key === "claude-opus")!, sonnet = provider.models.find(model => model.key === "claude-sonnet")!;
  assert.deepEqual([opus.calls, opus.input, opus.cacheWrite, opus.cacheRead, opus.output], [1, 10, 30, 40, 100]);
  assert.deepEqual([sonnet.calls, sonnet.input, sonnet.cacheWrite, sonnet.cacheRead, sonnet.output], [1, 20, 60, 80, 500]);
  assert.equal(opus.vendor, "anthropic"); assert.equal(sonnet.vendor, "anthropic");
  assert.ok(opus.lastAt && sonnet.lastAt);
  // Shares computed from the components the panel adds up: new input, cache reads, output.
  const newInput = (row: typeof opus) => row.input + row.cacheWrite, providerNewInput = provider.input + provider.cacheWrite;
  assert.equal(newInput(opus) / providerNewInput, 40 / 120); assert.equal(newInput(sonnet) / providerNewInput, 80 / 120);
  assert.equal(opus.cacheRead / provider.cacheRead, 40 / 120); assert.equal(sonnet.cacheRead / provider.cacheRead, 80 / 120);
  assert.equal(opus.output / provider.output, 100 / 600); assert.equal(sonnet.output / provider.output, 500 / 600);
  for (const field of ["calls", "input", "cacheWrite", "cacheRead", "output"] as const)
    assert.equal(provider.models.reduce((sum, model) => sum + model[field], 0), provider[field], `${field} stays whole`);
});

test("Provider 用量 keeps at most 8 models per provider and folds the rest into one complete 其他 row", () => {
  const data = emptyData(), directory = new StatsDirectory(); directory.loaded = true;
  directory.agents = [agent("many-agent", { provider: "claude-team", sessionId: "many-session" })];
  // Ten models: total tokens and every component grow with i, so the top eight are i=9…2.
  for (let i = 0; i < 10; i++)
    addCall(data, call(`many-${i}`, now - 100_000 + i * 1000, { sessionId: "many-session", model: `claude-model-${i}`,
      input: 10 * (i + 1), cacheWrite: 5 * (i + 1), cacheRead: 100 * (i + 1), output: 1000 * (i + 1) }), null, now);
  const result = tokenSnapshotSchema.parse(buildTokenSnapshot(data, { range: "7d", utcOffsetMinutes: 0 }, now, directory, coverage));
  const provider = result.providers!.find(row => row.key === "claude-team")!;
  assert.equal(provider.models.length, 9, "8 named models plus one 其他");
  assert.deepEqual(provider.models.slice(0, 8).map(model => model.key), [9, 8, 7, 6, 5, 4, 3, 2].map(i => `claude-model-${i}`));
  const other = provider.models.at(-1)!;
  assert.equal(other.key, "__other__"); assert.equal(other.label, "其他"); assert.equal(other.vendor, null);
  assert.deepEqual([other.calls, other.input, other.cacheWrite, other.cacheRead, other.output], [2, 30, 15, 300, 3000]);
  assert.equal(other.lastAt, new Date(now - 100_000 + 1000).toISOString(), "the merged row keeps the latest call");
  for (const model of [provider.models[0]!, other])
    assert.deepEqual(Object.keys(model).sort(), ["cacheRead", "cacheWrite", "calls", "input", "key", "label", "lastAt", "output", "vendor"]);
  for (const field of ["calls", "input", "cacheWrite", "cacheRead", "output"] as const)
    assert.equal(provider.models.reduce((sum, model) => sum + model[field], 0), provider[field], `${field} stays whole across the merge`);
});

test("Provider 用量: many providers × many models keep every provider row; the per-provider models give way first", context => {
  const build = (labelLength: number, projectLength: number) => {
    const data = emptyData(), directory = new StatsDirectory(); directory.loaded = true;
    // 30 providers (24 rows: 23 named and 其他), each running 10 models with long ids: the breakdown alone passes the 59,000-byte budget.
    for (let p = 0; p < 30; p++) {
      const provider = `provider-${String(p).padStart(2, "0")}`, cwd = `/work/${"p".repeat(projectLength)}-${p}`;
      directory.agents.push(agent(`agent-${p}`, { provider, sessionId: `session-${p}`, cwd, projectKey: cwd, projectName: cwd.slice(-240) }));
      for (let m = 0; m < 10; m++) addCall(data, call(`budget-${p}-${m}`, now - (p * 10 + m) * 1000, { sessionId: `session-${p}`, cwd,
        model: `${"m".repeat(labelLength)}-${p}-${m}`, input: 1000 + m, cacheWrite: 0, cacheRead: 5000 + m, output: 1000 * (30 - p) + m }), null, now);
    }
    return tokenSnapshotSchema.parse(buildTokenSnapshot(data, { range: "7d", utcOffsetMinutes: 0 }, now, directory, coverage));
  };
  const kept: number[] = [];
  for (const [labelLength, projectLength] of [[120, 4], [230, 4], [230, 200]] as const) {
    const result = build(labelLength, projectLength), bytes = Buffer.byteLength(JSON.stringify(result)), providers = result.providers!;
    const counts = new Set(providers.map(row => row.models.length)), count = providers[0]!.models.length;
    context.diagnostic(`labels of ${labelLength}, projects of ${projectLength}: ${bytes} bytes, ${providers.length} provider rows of ${count} models, ${result.sessions.length} sessions, ${result.projects.length} projects`);
    assert.ok(bytes < 59_000, `${bytes} bytes`);
    // Without the breakdown every row fits, so the breakdown may cost none: not a provider row, nor a session, model or project.
    assert.ok(Buffer.byteLength(JSON.stringify({ ...result, providers: providers.map(({ models: _models, ...row }) => row) })) < 59_000);
    assert.equal(providers.length, 24, "as many provider rows as without the breakdown");
    assert.equal(providers.at(-1)!.key, "__other__");
    assert.deepEqual([result.sessions.length, result.models.length, result.projects.length], [20, 24, 24]);
    // Every row keeps as many models as the room allows (named, then one 其他 row), and they add up to the row.
    assert.equal(counts.size, 1); assert.ok(count < 9, `${count} models`);
    kept.push(count);
    if (count) assert.ok(providers.every(row => row.models.at(-1)!.key === "__other__"));
    for (const row of providers) if (row.models.length) for (const field of ["calls", "input", "cacheWrite", "cacheRead", "output"] as const)
      assert.equal(row.models.reduce((sum, model) => sum + model[field], 0), row[field], `${row.key} ${field}`);
    for (const rows of [result.models, providers]) assert.equal(rows.reduce((sum, row) => sum + tokenTotal(row), 0), tokenTotal(result.totals));
  }
  assert.ok(kept[0]! >= kept[1]! && kept[1]! > kept[2]! && kept[2]! > 0, `a few models remain, fewer where there is less room: ${kept}`);
});

test("Provider 用量: a row without models (a snapshot from before the breakdown) still parses, as a row without a breakdown", () => {
  const data = emptyData(), directory = new StatsDirectory(); directory.loaded = true;
  directory.agents = [agent("old-agent", { provider: "claude-team", sessionId: "old-session" })];
  addCall(data, call("old", now - 1000, { sessionId: "old-session" }), null, now);
  const snapshot = buildTokenSnapshot(data, { range: "7d", utcOffsetMinutes: 0 }, now, directory, coverage);
  const legacy = JSON.parse(JSON.stringify({ ...snapshot, providers: snapshot.providers!.map(({ models: _models, ...row }) => row) }));
  assert.ok(legacy.providers.every((row: object) => !("models" in row)));
  const parsed = tokenSnapshotSchema.parse(legacy);
  assert.deepEqual(parsed.providers!.map(row => [row.key, row.models]), [["claude-team", []]]);
  const response = tokenResponseSchema.parse({ ...legacy, mode: "full", unchanged: false, revision: "r1" });
  assert.equal(response.mode, "full");
  assert.deepEqual(response.mode === "full" ? response.providers!.map(row => row.models) : null, [[]]);
});

test("Codex subagent threads count for the session that spawned them, through any depth and without loops", () => {
  const data = emptyData(), directory = new StatsDirectory(); directory.loaded = true;
  directory.agents = [agent("parent-agent", { provider: "codex-gateway", sessionId: "root-thread", title: "派出子 Agent 的会话" })];
  addCall(data, call("root", now - 4000, { source: "codex", sessionId: "root-thread", model: "gpt-5.5", output: 100 }), null, now);
  addCall(data, call("child", now - 3000, { source: "codex", sessionId: "child-thread", model: "gpt-5.5", output: 200, subagent: true }), null, now);
  // Counted before 2.13 knew the parent: no subagent flag, attributed when read all the same.
  addCall(data, call("grandchild", now - 2000, { source: "codex", sessionId: "grandchild-thread", model: "gpt-5.5", output: 300 }), null, now);
  addCall(data, call("loop", now - 1000, { source: "codex", sessionId: "loop-a", model: "gpt-5.5", output: 50 }), null, now);
  for (const [child, parent] of [["child-thread", "root-thread"], ["grandchild-thread", "child-thread"], ["loop-a", "loop-b"], ["loop-b", "loop-a"]]) noteThread(data, child, parent);
  const result = tokenSnapshotSchema.parse(buildTokenSnapshot(data, { range: "7d", utcOffsetMinutes: 0 }, now, directory, coverage));
  const root = result.sessions.find(session => session.sessionId === "root-thread")!;
  assert.equal(root.agentId, "parent-agent"); assert.equal(root.calls, 3); assert.equal(root.subagentCalls, 2); assert.equal(root.output, 600);
  assert.ok(!result.sessions.some(session => session.sessionId === "child-thread" || session.sessionId === "grandchild-thread"));
  assert.equal(result.models.find(row => row.key === "gpt-5.5")!.sessions, 2, "a parent and its threads are one session (the loop is another)");
  assert.deepEqual(result.providers!.map(row => [row.key, row.calls]), [["codex-gateway", 3], ["codex", 1]]);
  assert.equal(rootSession(data, "codex", "loop-a"), "loop-b"); assert.equal(rootSession(data, "claude", "child-thread"), "child-thread", "Claude subagents already log under their parent");
  assert.equal(noteThread(data, "x", "x"), false);
});

test("OpenCode subagent sessions count for the Paseo agent session that spawned them", () => {
  const data = emptyData(), directory = new StatsDirectory(); directory.loaded = true;
  directory.agents = [agent("oc-agent", { provider: "opencode", sessionId: "ses_own", title: "OpenCode agent" })];
  addCall(data, call("own", now - 2000, { source: "opencode", sessionId: "ses_own", model: "deepseek-v4.1-flash", output: 100 }), null, now);
  addCall(data, call("child", now - 1000, { source: "opencode", sessionId: "ses_sub", model: "deepseek-v4.1-flash", output: 200, subagent: true }), null, now);
  noteThread(data, "ses_sub", "ses_own");
  const result = tokenSnapshotSchema.parse(buildTokenSnapshot(data, { range: "7d", utcOffsetMinutes: 0 }, now, directory, coverage));
  assert.deepEqual(result.sessions.map(session => [session.sessionId, session.agentId, session.title, session.calls, session.subagentCalls, session.output]),
    [["ses_own", "oc-agent", "OpenCode agent", 2, 1, 300]]);
  assert.deepEqual(result.providers!.map(row => [row.key, row.calls]), [["opencode", 2]]);
  assert.equal(result.paseoShare, 1);
});

test("sessions run in fresh temporary directories are one 临时目录 project, unless a Paseo agent names their project", () => {
  const data = emptyData(), directory = new StatsDirectory(); directory.loaded = true;
  const temp = (name: string) => join(tmpdir(), name);
  directory.agents = [agent("in-temp", { sessionId: "agent-run", cwd: temp("agent-scratch"), projectKey: "scratch-key", projectName: "临时实验" })];
  for (const [index, cwd] of [temp("grok-AbCdEf12"), temp("grok-GhIjKl34"), "/tmp/run-1/sub", temp("agent-scratch"), "/home/me/app"].entries())
    addCall(data, call(`t${index}`, now - 1000 - index, { sessionId: index === 3 ? "agent-run" : `s${index}`, cwd, output: 100 * (index + 1) }), null, now);
  const result = tokenSnapshotSchema.parse(buildTokenSnapshot(data, { range: "7d", utcOffsetMinutes: 0 }, now, directory, coverage));
  assert.deepEqual(result.projects.map(row => [row.key, row.label, row.sessions]).sort(), [["/home/me/app", "app", 1], ["__temporary__", "临时目录", 3], ["scratch-key", "临时实验", 1]]);
  assert.equal(result.sessions.find(row => row.sessionId === "s0")?.project, "临时目录");
});

test("sessions beyond the session-detail window keep the unmatched row for their remainder", () => {
  const data = emptyData(), directory = new StatsDirectory(); directory.loaded = true;
  addCall(data, call("gone", now - 3000, { source: "omp", sessionId: "dropped-session", model: "glm-5.3-flash", output: 700 }), null, now);
  addCall(data, call("kept", now - 1000, { source: "omp", sessionId: "kept-session", model: "glm-5.3-flash", output: 100 }), null, now);
  // The retention window drops the session from the directory: its per-session buckets are pruned while its totals stay.
  data.sessions.delete("omp:dropped-session");
  pruneData(data, now);
  const result = tokenSnapshotSchema.parse(buildTokenSnapshot(data, { range: "90d", utcOffsetMinutes: 0 }, now, directory, coverage));
  assert.deepEqual(result.providers!.map(row => [row.key, row.calls]), [["omp", 1], [TOKEN_UNMATCHED, 1]]);
  assert.equal(result.providers!.reduce((sum, row) => sum + tokenTotal(row), 0), tokenTotal(result.totals), "the remainder row keeps the totals conserved");
});
