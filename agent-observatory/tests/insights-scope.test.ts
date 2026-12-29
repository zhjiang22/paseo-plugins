import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getInsightReport, listInsightJobs, startInsight, type InsightJob, type InsightListState, type InsightReport, type InsightRunner, type InsightSettings } from "../shared/insights";
import { getInsightSuggestions, startInsightSuggestions, type SuggestionJob, type SuggestionReport } from "../shared/insight-overview";
import type { SessionTrajectory } from "../shared/trajectory";
import type { PaseoApi } from "../server/paseo-types";
import { registerInsights, type InsightManagerOptions } from "../server/insights";
import { InsightStorage } from "../server/insight-storage";
import { SuggestionStorage } from "../server/insight-suggestions-storage";
import { deferred, reached, until, watchedManager } from "./insight-wait";
import { callerClient, pluginHost } from "./caller-host";

// Paseo 0.23 closes an RPC's client when its handler returns, before a queued job starts: manual jobs run on the plugin's own.
const epoch = Date.parse("2026-09-23T12:00:00Z"), at = new Date(epoch).toISOString();
const report: InsightReport = { summary: "实现已完成，验证流程有可复用之处", health: "watch", confidence: "high",
  findings: [{ id: "f1", severity: "medium", category: "quality", title: "补齐验证", detail: "缺少回归检查", evidence: ["r3"], recommendation: "新增回归检查" }], strengths: ["变更有明确范围"], nextActions: [], limitations: [] };
const suggestion: SuggestionReport = { headline: "统一跨项目的验证入口", summary: "多个会话均可改进验证流程", themes: [], actions: [], wins: ["范围明确"], watch: [] };
/** `minutes` ago: the newest report's session is the one a suggestion helper runs beside. */
const seed = (id: string, minutes: number): InsightJob => { const written = new Date(epoch - minutes * 60_000).toISOString(); return { id: `report-${id}`, agentId: id, agentTitle: id, projectName: "Project", createdAt: written, updatedAt: written,
  status: "completed", trigger: "manual", stage: "完成", eligibility: null, coverage: null, report, model: "grok-4.7", effort: "xhigh", usage: null, error: null }; };
const trajectory = (id: string): SessionTrajectory => ({ agent: { id, title: id, cwd: "/repo", workspaceId: `workspace-${id}`, archivedAt: null, provider: "fake", model: null, status: "idle", attentionReason: "finished" },
  project: { id: "p", name: "Project", rootPath: "/repo" }, capturedAt: at,
  rows: Array.from({ length: 12 }, (_, i) => ({ ref: `r${i}`, epoch: "e", seqStart: i, seqEnd: i, at, turnId: null, kind: i < 3 ? "user_message" : i < 6 ? "tool_call" : "assistant_message", text: "有据的执行结果", toolName: null, toolStatus: null })),
  coverage: { complete: true, hasOlder: false, hasNewer: false, gap: false, truncated: false, reason: null, projectedItems: 12, characters: 100, pages: 1, firstAt: at, lastAt: at, epoch: "e" },
  counts: { userTurns: 3, tools: 3, assistantMessages: 6, toolFailures: 0, errors: 0, observedTurnIds: 3 }, completionEvidence: { kind: "attention_finished", at } });
const FAKE = (model: string | null = null): InsightRunner => ({ kind: "provider", provider: "fake", model, thinkingOptionId: null });

type FakeAgent = { id: string; cwd: string | null; workspaceId: string | null; title: string | null; archivedAt: string | null };
type FakeWorkspace = { id: string; workspaceDirectory?: string; archivingAt?: string | null };
interface FakeDaemonOptions {
  agents?: Record<string, FakeAgent | null>; workspaces?: Record<string, FakeWorkspace | null>;
  agentErrors?: Record<string, Error>; workspaceErrors?: Record<string, Error>; createError?: Error;
  refuseSchema?: boolean; noRefresh?: boolean; noCurrentWorkspace?: boolean;
}
/** A daemon with sessions "old1" and "old2" (reported on) and "a", whose helpers answer once `gate` opens. */
function daemon(options: FakeDaemonOptions = {}) {
  const gate = deferred(), started = deferred(), cleaned = deferred(), helpers: { workspace: string; provider: string }[] = [], archived: string[] = [], creates: string[] = [], prompts: string[] = [];
  const agents = new Map<string, FakeAgent | null>(Object.entries(options.agents ?? {}));
  const workspaces = new Map<string, FakeWorkspace | null>(Object.entries(options.workspaces ?? {}));
  const agentErrors = new Map<string, Error>(Object.entries(options.agentErrors ?? {}));
  const workspaceErrors = new Map<string, Error>(Object.entries(options.workspaceErrors ?? {}));
  const defaultAgent = (id: string): FakeAgent => ({ id, cwd: "/repo", workspaceId: `workspace-${id}`, title: id, archivedAt: null });
  const defaultWorkspace = (workspace: string): FakeWorkspace => ({ id: workspace, workspaceDirectory: "/repo", archivingAt: null });
  const stale = [{ agent: { id: "stale", labels: { "observatory.role": "insight", "observatory.job": "gone" }, archivedAt: null } }];
  const agentRead = (id: string) => { const error = agentErrors.get(id); if (error) throw error; return agents.has(id) ? agents.get(id) : defaultAgent(id); };
  const workspaceRead = (workspace: string) => { const error = workspaceErrors.get(workspace); if (error) throw error; return workspaces.has(workspace) ? workspaces.get(workspace) : defaultWorkspace(workspace); };
  const agentHandle = (id: string) => {
    const archive = async () => { archived.push(id); cleaned.resolve(); };
    if (options.noRefresh) return { current: () => agentRead(id), archive };
    return { refresh: async () => { const agent = agentRead(id); return agent ? { agent, project: { id: "p", name: "Project", rootPath: agent.cwd ?? "/repo" } } : null; }, archive };
  };
  const workspaceHandle = (workspace: string) => {
    const agentsCreate = async (input: { prompt: string; config: { provider: string }; outputSchema?: unknown }) => {
      creates.push(workspace);
      if (options.refuseSchema && input.outputSchema) throw new Error("Provider does not support prompt.output_schema");
      if (options.createError) throw options.createError;
      if (workspaces.get(workspace) === null) throw new Error(`Workspace ${workspace} has no available directory`);
      helpers.push({ workspace, provider: input.config.provider }); prompts.push(input.prompt); started.resolve();
      const id = `helper-${helpers.length}`, lastMessage = JSON.stringify(input.prompt.includes('"headline"') ? suggestion : report);
      return { id, current: () => null, archive: async () => { archived.push(id); }, waitForFinish: async () => { await gate.promise; return { status: "idle", final: null, error: null, lastMessage }; } };
    };
    if (options.noRefresh) return options.noCurrentWorkspace ? { agents: { create: agentsCreate } } as never : { directory: "/repo", current: () => workspaceRead(workspace), agents: { create: agentsCreate } };
    return { refresh: async () => workspaceRead(workspace), agents: { create: agentsCreate } };
  };
  const api = {
    config: { get: async () => ({ config: { providers: {}, agentProfiles: [] } }) },
    providers: { snapshot: async () => ({ entries: [{ provider: "fake", label: "Fake", status: "ready", enabled: true, modes: [{ id: "ask", label: "Ask" }], models: [{ id: "plain", label: "Plain", isDefault: true }, { id: "picked", label: "Picked" }] }] }) },
    agents: { list: async () => ({ entries: stale, pageInfo: { hasMore: false } }), ref: agentHandle },
    workspaces: { ref: workspaceHandle },
  };
  return { api: api as unknown as PaseoApi, gate, started, cleaned, helpers, archived, creates, prompts, agents, workspaces };
}
/** A data folder with two reports from before. */
async function kept(saved: Partial<InsightSettings> = {}, jobs: InsightJob[] = [seed("old1", 60), seed("old2", 90)]) {
  const directory = await mkdtemp(join(tmpdir(), "insight-scope-")), storage = new InsightStorage(directory);
  const settings: InsightSettings = { autoEnabled: false, minTurns: 3, minTools: 3, cooldownHours: 6, runner: { kind: "auto" }, ...saved };
  await storage.saveSettings(settings); await storage.save({ settings, jobs, cooldowns: {}, activity: {}, revision: 1 }); await storage.close();
  return directory;
}
/** The plugin's insights on `host`. The two `…End` wait for a job by the plugin's own changes. */
async function insights(host: ReturnType<typeof pluginHost>, options: Partial<InsightManagerOptions> = {}) {
  const directory = await kept();
  let waiting: (() => void)[] = [], stopped = false;
  const close = registerInsights(host.server, { directory, now: () => epoch, findBinary: async () => null,
    fetch: async (paseo, id) => { await paseo.agents.ref(id).refresh(); return trajectory(id); }, onChange: () => { const woken = waiting; waiting = []; for (const wake of woken) wake(); }, ...options });
  const until = async <T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> => { for (;;) { const next = new Promise<void>(resolve => { waiting.push(resolve); }), value = await read(); if (done(value)) return value; await next; } };
  const over = (job: { status: string } | null) => !job || !["queued", "collecting", "analyzing"].includes(job.status);
  const stop = async () => { if (!stopped) { stopped = true; await close(); } };
  return {
    directory,
    suggestionEnd: (jobId: string) => until(async () => (await host.call<{ job: SuggestionJob }>(getInsightSuggestions, { jobId }, {})).job, over),
    reportEnd: (jobId: string) => until(async () => (await host.call<{ job: InsightJob }>(getInsightReport, { jobId }, {})).job, over),
    closeManager: stop,
    close: async () => { await stop(); await rm(directory, { recursive: true, force: true }); },
  };
}

test("manual suggestions and a manual report run to the end though the caller's client is closed when the RPC returns", async () => {
  const own = daemon(), app = daemon(), host = pluginHost(own.api), f = await insights(host);
  try {
    // The helper is still at work when the RPC has returned, and stays so while the app is gone: only the plugin's client is left.
    const asked = await host.call<SuggestionJob>(startInsightSuggestions, { days: 7, runner: FAKE("picked") }, app.api);
    await own.started.promise; own.gate.resolve();
    const suggested = await f.suggestionEnd(asked.id);
    assert.deepEqual([suggested.status, suggested.error, suggested.report?.headline, suggested.runner.model], ["completed", null, suggestion.headline, "picked"]);
    const started = await host.call<InsightJob>(startInsight, { agentId: "a", mode: "incremental", runner: FAKE() }, app.api), reported = await f.reportEnd(started.id);
    assert.deepEqual([reported.status, reported.error, reported.report?.summary, reported.runner?.model], ["completed", null, report.summary, "plain"]);
    assert.deepEqual(own.helpers, [{ workspace: "workspace-old1", provider: "fake/picked" }, { workspace: "workspace-a", provider: "fake/plain" }]);
    assert.deepEqual([app.helpers, app.archived], [[], []], "nothing runs on the caller's client");
    assert.deepEqual(own.archived.filter(id => id !== "stale"), ["helper-1", "helper-2"]);
  } finally { own.gate.resolve(); await f.close(); }
});

const archivedSource = {
  agents: { old1: { id: "old1", cwd: "/gone", workspaceId: "workspace-old1", title: "old1", archivedAt: at } },
  workspaces: { "workspace-old1": null },
};
test("an archived source workspace falls back to a readable report and persists the completed suggestion", async () => {
  const own = daemon(archivedSource), app = daemon(archivedSource), host = pluginHost(own.api), f = await insights(host);
  own.gate.resolve();
  try {
    const job = await host.call<SuggestionJob>(startInsightSuggestions, { days: 7, runner: FAKE() }, app.api);
    const result = await f.suggestionEnd(job.id);
    assert.equal(result.status, "completed", result.error ?? "");
    assert.deepEqual(own.creates, ["workspace-old2"]);
    assert.ok(own.archived.includes("helper-1"));
    assert.deepEqual(app.creates, []);
    await f.closeManager();
    const storage = new SuggestionStorage(f.directory);
    const saved = (await storage.load()).find(item => item.id === job.id);
    assert.equal(saved?.report?.headline, suggestion.headline);
    await storage.close();
  } finally { await f.close(); }
});

test("a denied fallback or no usable report workspace never starts a helper", async () => {
  for (const app of [
    daemon({ ...archivedSource, agentErrors: { old2: new Error("denied") } }),
    daemon({ ...archivedSource, workspaceErrors: { "workspace-old2": new Error("denied") } }),
    daemon({ ...archivedSource, workspaces: { ...archivedSource.workspaces, "workspace-old2": null } }),
  ]) {
    const own = daemon(), host = pluginHost(own.api), f = await insights(host);
    own.gate.resolve();
    try {
      await assert.rejects(host.call(startInsightSuggestions, { days: 7, runner: FAKE() }, app.api));
      assert.deepEqual(own.creates, []);
    } finally { await f.close(); }
  }
});

test("never switch workspaces after admission or retry a failed creation", async () => {
  for (const [own, expected] of [
    [daemon({ agents: { old1: { ...archivedSource.agents.old1, workspaceId: "moved" } } }), []],
    [daemon({ createError: new Error("creation failed") }), ["workspace-old1"]],
  ] as const) {
    const host = pluginHost(own.api), f = await insights(host);
    own.gate.resolve();
    try {
      const job = await host.call<SuggestionJob>(startInsightSuggestions, { days: 7, runner: FAKE() }, daemon().api);
      assert.equal((await f.suggestionEnd(job.id)).status, "failed");
      assert.deepEqual(own.creates, expected);
      assert.equal(own.helpers.length, 0);
    } finally { await f.close(); }
  }
});

test("the clean-up of helpers an earlier run left does not depend on the first call's client", async () => {
  const own = daemon(), app = daemon(), host = pluginHost(own.api), f = await insights(host), used: string[] = [];
  try {
    await host.call(listInsightJobs, {}, app.api, { used });
    await own.cleaned.promise;
    assert.deepEqual([own.archived, app.archived, used], [["stale"], [], []]);
  } finally { await f.close(); }
});

test("a host without a client for the plugin (before Paseo 0.23) keeps running manual jobs on the RPC's", async () => {
  const app = daemon(), host = pluginHost(), f = await insights(host);
  app.gate.resolve();
  try {
    const asked = await host.call<SuggestionJob>(startInsightSuggestions, { days: 7, runner: FAKE() }, app.api);
    assert.equal((await f.suggestionEnd(asked.id)).status, "completed");
    const started = await host.call<InsightJob>(startInsight, { agentId: "a", mode: "incremental", runner: FAKE() }, app.api);
    assert.equal((await f.reportEnd(started.id)).status, "completed");
    assert.deepEqual(app.helpers.map(helper => helper.workspace), ["workspace-old1", "workspace-a"]);
  } finally { await f.close(); }
});

test("a caller cannot have a session analysed that their own client may not read", async () => {
  const own = daemon(), app = daemon(), host = pluginHost(own.api), f = await insights(host);
  own.gate.resolve();
  try {
    await assert.rejects(host.call(startInsight, { agentId: "a", mode: "incremental", runner: FAKE() }, app.api, { hidden: ["a"] }), /a is outside session scope/);
    // "old1" has the newest report: a helper would run in its workspace.
    await assert.rejects(host.call(startInsightSuggestions, { days: 7, runner: FAKE() }, app.api, { hidden: ["old1"] }), /old1 is outside session scope/);
    const { jobs, activeCount } = await host.call<InsightListState>(listInsightJobs, {}, app.api);
    assert.deepEqual([jobs.map(job => job.agentId), activeCount, (await host.call<{ history: unknown[] }>(getInsightSuggestions, {}, app.api)).history.length], [["old1", "old2"], 0, 0], "nothing is queued");
    assert.deepEqual(own.helpers, []);
    // What they may read is analysed.
    const started = await host.call<InsightJob>(startInsight, { agentId: "a", mode: "incremental", runner: FAKE() }, app.api, { hidden: ["old1"] });
    assert.equal((await f.reportEnd(started.id)).status, "completed");
  } finally { await f.close(); }
});

test("the Grok CLI needs no session, so suggestions with it ask the caller for none", async () => {
  const own = daemon(), app = daemon(), host = pluginHost(own.api), used: string[] = [];
  const f = await insights(host, { findBinary: async () => "/fake/grok", run: async () => JSON.stringify(suggestion) });
  try {
    for (const runner of [{ kind: "grok" }, { kind: "auto" }, undefined]) {
      const asked = await host.call<SuggestionJob>(startInsightSuggestions, { days: 7, runner }, app.api, { used });
      assert.equal((await f.suggestionEnd(asked.id)).status, "completed");
    }
    // No helper is started, but the caller still checks the report sessions its input comes from.
    assert.deepEqual(own.helpers, []);
    assert.deepEqual([...new Set(used)], ["agents.ref(old1).refresh", "agents.ref(old2).refresh"]);
    // Even Grok validates that the caller can read every report session it draws its input from.
    await assert.rejects(host.call(startInsightSuggestions, { days: 7, runner: { kind: "grok" } }, app.api, { hidden: ["old1"] }), /old1 is outside session scope/);
  } finally { await f.close(); }
});

test("a manual request that meets a queued automatic job only follows it on Paseo 0.23", async () => {
  const own = daemon(), app = daemon(), directory = await kept({ autoEnabled: true, runner: FAKE() });
  const manager = watchedManager({ directory, now: () => epoch, own: own.api, findBinary: async () => null, fetch: async (_paseo, id) => trajectory(id) });
  const clock = { timeZone: "Asia/Tokyo" };
  try {
    // "a" is being analysed; automatic work, which comes with the plugin's own client from a hook, waits behind it.
    const running = await manager.start(own.api, "a"); await own.started.promise;
    const first = await manager.start(own.api, "b", "auto"), set = await manager.suggest(own.api, 30, undefined, "auto");
    const autoSet = structuredClone((await manager.suggestions(set.id)).job!);
    const followedSet = await manager.suggest(callerClient(app.api).paseo, 30, FAKE("picked"), "manual", clock);
    const followedReport = await manager.start(callerClient(app.api).paseo, "b", "manual", "different question", "full", FAKE("picked"));
    const afterSet = (await manager.suggestions(set.id)).job!;
    assert.deepEqual([followedSet.id, followedSet.trigger, followedSet.runner.model, followedSet.window], [set.id, "auto", autoSet.runner.model, autoSet.window], "the automatic set keeps its runner and clock");
    assert.deepEqual([afterSet.id, afterSet.trigger, afterSet.runner.model, afterSet.trigger === "auto" && afterSet.window.timeZone], [set.id, "auto", autoSet.runner.model, autoSet.window.timeZone]);
    assert.equal(followedReport.id, first.id); assert.equal(followedReport.trigger, "auto");
    assert.deepEqual((await manager.report(first.id)).job?.trigger, "auto");
    // The caller is not asked for any session, and no extra job or helper is queued.
    assert.equal((await manager.suggestions()).history.length, 1);
    own.gate.resolve();
    for (const { id } of [running, first]) await reached(manager, async () => (await manager.report(id)).job, "completed");
    await reached(manager, async () => (await manager.suggestions(set.id)).job, "completed");
    // The automatic set runs in the queue behind the report it follows, with its own runner, and picks a report workspace in its window.
    assert.equal(own.helpers.length, 3);
    assert.deepEqual(own.helpers.slice(0, 2), [{ workspace: "workspace-a", provider: "fake/plain" }, { workspace: "workspace-b", provider: "fake/plain" }]);
    assert.equal(own.helpers[2].provider, "fake/plain"); assert.ok(["workspace-a", "workspace-b"].includes(own.helpers[2].workspace));
    assert.deepEqual([own.creates, app.creates], [own.helpers.map(helper => helper.workspace), []]);
  } finally { own.gate.resolve(); await manager.close(); await rm(directory, { recursive: true, force: true }); }
});

test("before Paseo 0.23 a manual request still moves a waiting automatic job up with the picked runner", async () => {
  const app = daemon(), directory = await kept({ autoEnabled: true, runner: FAKE() });
  const manager = watchedManager({ directory, now: () => epoch, findBinary: async () => null, fetch: async (_paseo, id) => trajectory(id) });
  try {
    const running = await manager.start(app.api, "a"); await app.started.promise;
    const first = await manager.start(app.api, "b", "auto"), report = await manager.start(app.api, "c", "auto"), set = await manager.suggest(app.api, 30, undefined, "auto");
    const promotedSet = await manager.suggest(app.api, 30, FAKE("picked"));
    const promotedReport = await manager.start(app.api, "c", "manual", undefined, "full", FAKE("picked"));
    assert.deepEqual([[promotedSet.id, promotedSet.trigger], [promotedReport.id, promotedReport.trigger]], [[set.id, "manual"], [report.id, "manual"]]);
    app.gate.resolve();
    for (const { id } of [running, report, first]) await reached(manager, async () => (await manager.report(id)).job, "completed");
    await reached(manager, async () => (await manager.suggestions(set.id)).job, "completed");
    // Before 0.23 the promoted set also picks its report session when it runs: "a" is now the newest report.
    assert.deepEqual(app.helpers, [{ workspace: "workspace-a", provider: "fake/plain" }, { workspace: "workspace-a", provider: "fake/picked" },
      { workspace: "workspace-c", provider: "fake/picked" }, { workspace: "workspace-b", provider: "fake/plain" }]);
    assert.equal((await manager.report(first.id)).job?.trigger, "auto");
  } finally { app.gate.resolve(); await manager.close(); await rm(directory, { recursive: true, force: true }); }
});

test("the new start RPCs require the caller's workspace.write and daemon.manage permissions", async () => {
  const own = daemon(), app = daemon(), host = pluginHost(own.api), f = await insights(host);
  own.gate.resolve();
  try {
    await assert.rejects(host.call(startInsightSuggestions, { days: 7, runner: FAKE() }, app.api, { permissions: ["daemon.manage", "workspace.read"] }), /workspace\.write/);
    await assert.rejects(host.call(startInsight, { agentId: "a", mode: "incremental", runner: FAKE() }, app.api, { permissions: ["workspace.read", "workspace.write"] }), /daemon\.manage/);
    assert.deepEqual(own.creates, []);
    const queued = await host.call<SuggestionJob>(startInsightSuggestions, { days: 7, runner: FAKE() }, app.api);
    assert.equal((await f.suggestionEnd(queued.id)).status, "completed");
  } finally { await f.close(); }
});


test("automatic suggestions choose a usable report workspace when the job runs, on older hosts and Paseo 0.23", async () => {
  for (const own of [false, true]) {
    const host = daemon({ workspaces: { "workspace-old1": null } }), directory = await kept({ autoEnabled: true, runner: FAKE() });
    const manager = watchedManager({ directory, now: () => epoch, own: own ? host.api : undefined, findBinary: async () => null,
      fetch: async (_paseo, id) => trajectory(id) });
    host.gate.resolve();
    try {
      const set = await manager.suggest(host.api, 7, FAKE(), "auto");
      const done = await reached(manager, async () => (await manager.suggestions(set.id)).job, "completed");
      assert.equal(done.error, null, `own=${own}`);
      // The newest report's workspace has no directory, so the next report's usable workspace is chosen.
      assert.deepEqual(host.creates, ["workspace-old2"], `own=${own}`);
    } finally { host.gate.resolve(); await manager.close(); await rm(directory, { recursive: true, force: true }); }
  }
});

test("before Paseo 0.23 a suggestion with no usable report workspace fails explicitly", async () => {
  const app = daemon({ workspaces: { "workspace-old1": null, "workspace-old2": null } }), directory = await kept({ autoEnabled: true, runner: FAKE() });
  const manager = watchedManager({ directory, now: () => epoch, findBinary: async () => null, fetch: async (_paseo, id) => trajectory(id) });
  try {
    const set = await manager.suggest(app.api, 7, FAKE(), "auto");
    const done = await reached(manager, async () => (await manager.suggestions(set.id)).job, "failed");
    assert.match(done.error ?? "", /所选报告会话中没有可用的工作区/);
    assert.deepEqual(app.creates, []);
  } finally { await manager.close(); await rm(directory, { recursive: true, force: true }); }
});

test("before Paseo 0.23 a denied report read stops the workspace search", async () => {
  const app = daemon({ workspaces: { "workspace-old1": null }, agentErrors: { old2: new Error("denied") } }), directory = await kept({ autoEnabled: true, runner: FAKE() });
  const manager = watchedManager({ directory, now: () => epoch, findBinary: async () => null, fetch: async (_paseo, id) => trajectory(id) });
  try {
    const set = await manager.suggest(app.api, 7, FAKE(), "auto");
    const done = await reached(manager, async () => (await manager.suggestions(set.id)).job, "failed");
    assert.match(done.error ?? "", /denied/);
    assert.deepEqual(app.creates, []);
  } finally { await manager.close(); await rm(directory, { recursive: true, force: true }); }
});

test("before Paseo 0.23 suggestion source selection tolerates SDK handles without refresh", async () => {
  const app = daemon({ noRefresh: true }), directory = await kept({ autoEnabled: true, runner: FAKE() });
  const manager = watchedManager({ directory, now: () => epoch, findBinary: async () => null, fetch: async (_paseo, id) => trajectory(id) });
  try {
    const set = await manager.suggest(app.api, 7, FAKE(), "auto");
    app.gate.resolve();
    const done = await reached(manager, async () => (await manager.suggestions(set.id)).job, "completed");
    assert.equal(done.error, null);
    assert.deepEqual(app.creates, ["workspace-old1"]);
  } finally { app.gate.resolve(); await manager.close(); await rm(directory, { recursive: true, force: true }); }
});

test("a new manual suggestion creates only one helper when Paseo 0.11 refuses the output schema", async () => {
  const own = daemon({ refuseSchema: true }), app = daemon({ refuseSchema: true }), host = pluginHost(own.api), f = await insights(host);
  own.gate.resolve();
  try {
    const job = await host.call<SuggestionJob>(startInsightSuggestions, { days: 7, runner: FAKE() }, app.api);
    const done = await f.suggestionEnd(job.id);
    assert.equal(done.status, "failed");
    assert.match(done.error ?? "", /prompt\.output_schema/);
    assert.deepEqual(own.creates, ["workspace-old1"]);
    assert.deepEqual(app.creates, []);
  } finally { await f.close(); }
});

test("an older host still retries once without the schema when Paseo 0.11 refuses the create", async () => {
  const app = daemon({ refuseSchema: true }), host = pluginHost(), f = await insights(host);
  app.gate.resolve();
  try {
    const job = await host.call<SuggestionJob>(startInsightSuggestions, { days: 7, runner: FAKE() }, app.api);
    const done = await f.suggestionEnd(job.id);
    assert.equal(done.status, "completed", done.error ?? "");
    assert.deepEqual(app.creates, ["workspace-old1", "workspace-old1"]);
    assert.equal(app.helpers.length, 1);
  } finally { await f.close(); }
});


test("even with Grok or auto, a Paseo 0.23 caller must be able to read every report in the window", async () => {
  const own = daemon(), app = daemon(), host = pluginHost(own.api);
  const f = await insights(host, { findBinary: async () => "/fake/grok", run: async () => JSON.stringify(suggestion) });
  try {
    for (const runner of [{ kind: "grok" }, { kind: "auto" }, undefined]) {
      await assert.rejects(host.call(startInsightSuggestions, { days: 7, runner }, app.api, { hidden: ["old2"] }), /old2 is outside session scope/);
    }
    const ok = await host.call<SuggestionJob>(startInsightSuggestions, { days: 7, runner: { kind: "grok" } }, app.api);
    assert.equal((await f.suggestionEnd(ok.id)).status, "completed");
  } finally { await f.close(); }
});

test("a workspace whose current() snapshot is null is skipped; a handle without refresh or current stays compatible", async () => {
  const unavailable = { noRefresh: true, workspaces: { "workspace-old1": null } };
  const own = daemon(unavailable), app = daemon(unavailable), directory = await kept();
  const manager = watchedManager({ directory, now: () => epoch, own: own.api, findBinary: async () => null, fetch: async (_paseo, id) => trajectory(id) });
  own.gate.resolve();
  try {
    const job = await manager.suggest(app.api, 7, FAKE());
    const done = await until(manager, async () => (await manager.suggestions(job.id)).job, current => !["queued", "collecting", "analyzing"].includes(current.status));
    assert.equal(done.status, "completed", done.error ?? "");
    assert.deepEqual(own.creates, ["workspace-old2"]);
  } finally { await manager.close(); await rm(directory, { recursive: true, force: true }); }
  const legacy = daemon({ noRefresh: true, noCurrentWorkspace: true }), legacyHost = pluginHost(legacy.api), legacyF = await insights(legacyHost);
  legacy.gate.resolve();
  try {
    const job = await legacyHost.call<SuggestionJob>(startInsightSuggestions, { days: 7, runner: FAKE() }, daemon().api);
    assert.equal((await legacyF.suggestionEnd(job.id)).status, "completed");
    assert.deepEqual(legacy.creates, ["workspace-old1"]);
  } finally { await legacyF.close(); }
});

test("a queued manual suggestion keeps the runner and report context frozen before the caller closes", async () => {
  const own = daemon(), app = daemon(), directory = await kept({ autoEnabled: true, runner: FAKE("plain") });
  const manager = watchedManager({ directory, now: () => epoch, own: own.api, findBinary: async () => null, fetch: async (_paseo, id) => trajectory(id) });
  try {
    const running = await manager.start(own.api, "a"); await own.started.promise;
    const caller = callerClient(app.api);
    const queued = await manager.suggest(caller.paseo, 7); caller.close();
    // Changing the default runner while the set waits must not replace what the caller chose.
    await manager.configure({ runner: FAKE("picked") });
    own.gate.resolve();
    await reached(manager, async () => (await manager.report(running.id)).job, "completed");
    const done = await reached(manager, async () => (await manager.suggestions(queued.id)).job, "completed");
    assert.equal(done.runner.model, "plain");
    assert.deepEqual(own.helpers, [{ workspace: "workspace-a", provider: "fake/plain" }, { workspace: "workspace-old1", provider: "fake/plain" }]);
    assert.match(own.prompts[1], /old1/); assert.match(own.prompts[1], /old2/); assert.doesNotMatch(own.prompts[1], /"a"/);
  } finally { own.gate.resolve(); await manager.close(); await rm(directory, { recursive: true, force: true }); }
});


test("a Paseo 0.23 manual prompt checks sources cited by closed earlier actions", async () => {
  const own = daemon(), app = daemon(), directory = await kept({}, [seed("old1", 60), seed("old2", 90), seed("old3", 20000)]);
  const evidence = { R1: { jobId: "report-old3", findingId: null, agentId: "old3", agentTitle: "old3", projectName: "Project", title: "早先报告", severity: null, category: null } };
  const prior: SuggestionJob = { id: "earlier", createdAt: at, updatedAt: at, status: "completed", trigger: "manual", stage: "完成",
    window: { days: 7, from: at, to: at, reports: 2, findings: 0, agents: 0, timeZone: null },
    runner: { kind: "grok", label: "Grok", provider: null, model: "grok-4.7", thinkingOptionId: "xhigh", modeId: null, sessionAgentId: null },
    usage: null, error: null, basis: ["report-old3"],
    report: { ...suggestion, actions: [{ id: "act", title: "沿用旧规则", why: "已经验证有效", steps: ["继续执行"], scope: "workflow", impact: "low", effort: "small", projects: [], evidence: ["R1"], instruction: null, task: null }] },
    evidence, feedback: { act: { status: "done", updatedAt: at } } };
  const storage = new SuggestionStorage(directory); await storage.save([prior]); await storage.close();
  const manager = watchedManager({ directory, now: () => epoch, own: own.api, findBinary: async () => null, fetch: async (_paseo, id) => trajectory(id) });
  own.gate.resolve();
  try {
    await assert.rejects(manager.suggest(callerClient(app.api, ["old3"]).paseo, 7, FAKE()), /old3 is outside session scope/);
    const job = await manager.suggest(callerClient(app.api).paseo, 7, FAKE());
    const done = await until(manager, async () => (await manager.suggestions(job.id)).job, current => !["queued", "collecting", "analyzing"].includes(current.status));
    assert.equal(done.status, "completed", done.error ?? "");
    const prompt = own.prompts[0]!;
    assert.match(prompt, /earlier/); assert.match(prompt, /沿用旧规则/);
  } finally { await manager.close(); await rm(directory, { recursive: true, force: true }); }
});


test("a caller-scoped manual suggestion validates report sources before window truncation and freezes auto selection", async () => {
  // 30 large reports: the oldest is cut from the prompt by its character budget, yet its session still has to be readable.
  const large: InsightReport = { ...report, findings: Array.from({ length: 12 }, (_, index) => ({ ...report.findings[0], id: `f${index}`, detail: "细节".repeat(300), recommendation: "建议".repeat(200) })) };
  const jobs = Array.from({ length: 30 }, (_, index) => ({ ...seed(`r${index}`, 60 + index), report: index === 0 ? report : large }));
  const own = daemon(), app = daemon(), directory = await kept({ runner: { kind: "auto" } }, jobs);
  const manager = watchedManager({ directory, now: () => epoch, own: own.api, findBinary: async () => "/fake/grok", run: async () => JSON.stringify(suggestion), fetch: async (_paseo, id) => trajectory(id) });
  try {
    await assert.rejects(manager.suggest(callerClient(app.api, ["r29"]).paseo, 7), /r29 is outside session scope/);
    const queued = await manager.suggest(callerClient(app.api).paseo, 7);
    // Changing the configured runner while the auto job waits must not alter the runner frozen for it.
    await manager.configure({ runner: { kind: "provider", provider: "fake", model: null, thinkingOptionId: null } });
    const done = await until(manager, async () => (await manager.suggestions(queued.id)).job, current => !["queued", "collecting", "analyzing"].includes(current.status));
    assert.equal(done.status, "completed", done.error ?? "");
    assert.equal(done.runner.kind, "grok");
  } finally { await manager.close(); await rm(directory, { recursive: true, force: true }); }
});
