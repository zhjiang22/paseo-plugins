import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getInsightReport, listInsightJobs, startInsight, updateInsightSettings, type InsightJob, type InsightListState, type InsightReport, type InsightRunner, type InsightSettings } from "../shared/insights";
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

test("a report session deleted from Paseo is passed over, and the search ends at the first usable workspace", async () => {
  for (const older of [false, true]) for (const trigger of ["manual", "auto"] as const) {
    // "old1" has the newest report and is gone; "old3", gone too, has the oldest.
    const gone = { agents: { old1: null, old3: null } }, own = daemon(gone), directory = await kept({ autoEnabled: true, runner: FAKE() }, [seed("old1", 60), seed("old2", 90), seed("old3", 120)]);
    const manager = watchedManager({ directory, now: () => epoch, own: older ? undefined : own.api, findBinary: async () => null, fetch: async (_paseo, id) => trajectory(id) });
    const caller = callerClient(daemon(gone).api);
    own.gate.resolve();
    try {
      const set = await manager.suggest(older || trigger === "auto" ? own.api : caller.paseo, 7, FAKE(), trigger); caller.close();
      const done = await reached(manager, async () => (await manager.suggestions(set.id)).job, "completed"), name = `${older ? "older host" : "0.23"}, ${trigger}`;
      assert.deepEqual([done.window.reports, own.creates], [3, ["workspace-old2"]], name);
      // In the RPC the caller is asked for as much as it takes to find the workspace, and no more.
      if (caller.used.length) assert.deepEqual([name, caller.used], ["0.23, manual", ["agents.ref(old1).refresh", "agents.ref(old2).refresh", "workspaces.ref(workspace-old2).refresh"]]);
    } finally { own.gate.resolve(); await manager.close(); await rm(directory, { recursive: true, force: true }); }
  }
  // Every session gone: a clear answer, not the generic one.
  const own = daemon(), host = pluginHost(own.api), f = await insights(host);
  try { await assert.rejects(host.call(startInsightSuggestions, { days: 7, runner: FAKE() }, daemon({ agents: { old1: null, old2: null } }).api), /所选报告会话中没有可用的工作区/); assert.deepEqual(own.creates, []); }
  finally { await f.close(); }
});

test("only the session and workspace a helper runs in are asked of the caller, and none for the Grok CLI", async () => {
  const own = daemon(), app = daemon(), host = pluginHost(own.api), f = await insights(host), used: string[] = [];
  own.gate.resolve();
  try {
    // Every caller of these RPCs reads all stored reports anyway: one about a session they may not read does not stop them.
    const asked = await host.call<SuggestionJob>(startInsightSuggestions, { days: 7, runner: FAKE() }, app.api, { hidden: ["old2"], used });
    assert.equal((await f.suggestionEnd(asked.id)).status, "completed");
    assert.deepEqual(used, ["agents.ref(old1).refresh", "workspaces.ref(workspace-old1).refresh"]);
  } finally { await f.close(); }
  const grok = await insights(host, { findBinary: async () => "/fake/grok", run: async () => JSON.stringify(suggestion) }), none: string[] = [];
  try {
    const gone = daemon({ agents: { old1: null, old2: null } });
    for (const runner of [{ kind: "grok" }, { kind: "auto" }, undefined]) for (const [api, hidden] of [[app.api, ["old1"]], [gone.api, []]] as const) {
      const asked = await host.call<SuggestionJob>(startInsightSuggestions, { days: 7, runner }, api, { hidden, used: none });
      assert.equal((await grok.suggestionEnd(asked.id)).status, "completed");
    }
    assert.deepEqual(none, []);
  } finally { await grok.close(); }
});

for (const older of [false, true]) test(`a manual request that meets a queued automatic job moves it up with everything the user asked for (${older ? "before Paseo 0.23" : "Paseo 0.23"})`, async () => {
  // "c" was reported on ten hours ago: unasked, its next report only reads what is new since.
  const old = seed("c", 600), before = { ...old, source: { epoch: "e", endSeq: 5, capturedAt: old.updatedAt, userTurns: 3, lastTurnId: null, observedTurnCounter: 0, observedGeneration: 0 } };
  const own = daemon(archivedSource), app = daemon(archivedSource), directory = await kept({ autoEnabled: true, runner: FAKE() }, [seed("old1", 60), seed("old2", 90), before]);
  const manager = watchedManager({ directory, now: () => epoch, own: older ? undefined : own.api, findBinary: async () => null, fetch: async (_paseo, id) => trajectory(id) });
  /** An RPC: on Paseo 0.23 its client is closed when it returns. */
  const rpc = async <T>(run: (paseo: PaseoApi) => Promise<T>, hidden: string[] = []): Promise<T> => { if (older) return run(own.api); const caller = callerClient(app.api, hidden); try { return await run(caller.paseo); } finally { caller.close(); } };
  try {
    // "a" is being analysed; automatic work, which comes with the plugin's own client from a hook, waits behind it.
    const running = await manager.start(own.api, "a"); await own.started.promise;
    const first = await manager.start(own.api, "b", "auto"), report = await manager.start(own.api, "c", "auto"), set = await manager.suggest(own.api, 30, undefined, "auto");
    const promotedSet = await rpc(paseo => manager.suggest(paseo, 30, FAKE("picked"), "manual", { timeZone: "Asia/Tokyo" }));
    const promotedReport = await rpc(paseo => manager.start(paseo, "c", "manual", "为什么测试反复失败？", "full", FAKE("picked")));
    assert.deepEqual([[promotedSet.id, promotedSet.trigger], [promotedReport.id, promotedReport.trigger]], [[set.id, "manual"], [report.id, "manual"]]);
    // A caller who may not read the session leaves the waiting job as it is.
    if (!older) await assert.rejects(rpc(paseo => manager.start(paseo, "b", "manual", "?", "full", FAKE("picked")), ["b"]), /b is outside session scope/);
    own.gate.resolve();
    for (const { id } of [running, report, first]) await reached(manager, async () => (await manager.report(id)).job, "completed");
    const doneSet = await reached(manager, async () => (await manager.suggestions(set.id)).job, "completed"), doneReport = (await manager.report(report.id)).job!;
    // Checked with the caller, "old2" stays the set's source; an older host takes the newest report when the set runs, now "a".
    assert.deepEqual(own.helpers, [{ workspace: "workspace-a", provider: "fake/plain" }, { workspace: older ? "workspace-a" : "workspace-old2", provider: "fake/picked" },
      { workspace: "workspace-c", provider: "fake/picked" }, { workspace: "workspace-b", provider: "fake/plain" }]);
    assert.deepEqual([doneSet.window.timeZone, doneReport.reviewContext?.mode], ["Asia/Tokyo", "full"]);
    assert.match(own.prompts[2]!, /为什么测试反复失败？/);
    assert.deepEqual([(await manager.report(first.id)).job?.trigger, app.helpers], ["auto", []]);
  } finally { own.gate.resolve(); await manager.close(); await rm(directory, { recursive: true, force: true }); }
});

test("a create refused for its output schema is made once more without it, in the same workspace, on every host", async () => {
  for (const older of [false, true]) {
    const own = daemon({ refuseSchema: true }), host = pluginHost(older ? undefined : own.api), f = await insights(host);
    own.gate.resolve();
    try {
      const job = await host.call<SuggestionJob>(startInsightSuggestions, { days: 7, runner: FAKE() }, older ? own.api : daemon().api), done = await f.suggestionEnd(job.id);
      assert.equal(done.status, "completed", done.error ?? "");
      assert.deepEqual([own.creates, own.helpers.length], [["workspace-old1", "workspace-old1"], 1], "one helper");
    } finally { await f.close(); }
  }
});

test("one failed runner read fails one job: the next one, on the same client, reads again (#86)", async () => {
  for (const older of [false, true]) {
    const own = daemon(), config = (own.api as unknown as { config: { get(): Promise<unknown> } }).config, read = config.get;
    let reads = 0, failing = true;
    config.get = async () => { reads++; if (failing) throw new Error("Daemon client closed"); return read(); };
    const host = pluginHost(older ? undefined : own.api), f = await insights(host), app = older ? own.api : daemon().api;
    own.gate.resolve();
    try {
      const report = async (agentId: string) => f.reportEnd((await host.call<InsightJob>(startInsight, { agentId, mode: "incremental", runner: FAKE() }, app)).id);
      const failed = await report("a"); assert.equal(failed.status, "failed"); assert.match(failed.error ?? "", /Daemon client closed/);
      // The page's poll asks for the runner's name and whether it can run: one read, also while none is kept.
      await host.call(updateInsightSettings, { runner: FAKE() }, app); reads = 0;
      const list = () => host.call<InsightListState>(listInsightJobs, {}, app);
      assert.equal((await list()).available, false); assert.equal(reads, 1, "one read per poll"); await list(); assert.equal(reads, 2);
      failing = false; // The clock of this test stands still, so a kept failure would still count as fresh.
      const done = await report("a"); assert.deepEqual([done.status, done.error], ["completed", null]);
      const suggested = await f.suggestionEnd((await host.call<SuggestionJob>(startInsightSuggestions, { days: 7, runner: FAKE() }, app)).id);
      assert.deepEqual([suggested.status, suggested.error, (await list()).available, reads], ["completed", null, true, 3], "and a good read is shared by all of them");
    } finally { await f.close(); }
  }
});
