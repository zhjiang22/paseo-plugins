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
import { deferred, reached, watchedManager } from "./insight-wait";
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

/** A daemon with sessions "old1" and "old2" (reported on) and "a", whose helpers answer once `gate` opens. */
function daemon() {
  const gate = deferred(), started = deferred(), cleaned = deferred(), helpers: { workspace: string; provider: string }[] = [], archived: string[] = [];
  const stale = [{ agent: { id: "stale", labels: { "observatory.role": "insight", "observatory.job": "gone" }, archivedAt: null } }];
  const api = {
    config: { get: async () => ({ config: { providers: {}, agentProfiles: [] } }) },
    providers: { snapshot: async () => ({ entries: [{ provider: "fake", label: "Fake", status: "ready", enabled: true, modes: [{ id: "ask", label: "Ask" }], models: [{ id: "plain", label: "Plain", isDefault: true }, { id: "picked", label: "Picked" }] }] }) },
    agents: { list: async () => ({ entries: stale, pageInfo: { hasMore: false } }),
      ref: (id: string) => ({ refresh: async () => ({ agent: { id, cwd: "/repo", workspaceId: `workspace-${id}`, title: id, archivedAt: null } }), archive: async () => { archived.push(id); cleaned.resolve(); } }) },
    workspaces: { ref: (workspace: string) => ({ agents: { create: async (options: { prompt: string; config: { provider: string } }) => {
      helpers.push({ workspace, provider: options.config.provider }); started.resolve();
      const id = `helper-${helpers.length}`, lastMessage = JSON.stringify(options.prompt.includes('"headline"') ? suggestion : report);
      return { id, current: () => null, archive: async () => { archived.push(id); }, waitForFinish: async () => { await gate.promise; return { status: "idle", final: null, error: null, lastMessage }; } };
    } } }) },
  };
  return { api: api as unknown as PaseoApi, gate, started, cleaned, helpers, archived };
}
/** A data folder with two reports from before. */
async function kept(saved: Partial<InsightSettings> = {}) {
  const directory = await mkdtemp(join(tmpdir(), "insight-scope-")), storage = new InsightStorage(directory);
  const settings: InsightSettings = { autoEnabled: false, minTurns: 3, minTools: 3, cooldownHours: 6, runner: { kind: "auto" }, ...saved };
  await storage.saveSettings(settings); await storage.save({ settings, jobs: [seed("old1", 60), seed("old2", 90)], cooldowns: {}, activity: {}, revision: 1 }); await storage.close();
  return directory;
}
/** The plugin's insights on `host`. The two `…End` wait for a job by the plugin's own changes. */
async function insights(host: ReturnType<typeof pluginHost>, options: Partial<InsightManagerOptions> = {}) {
  const directory = await kept();
  let waiting: (() => void)[] = [];
  const close = registerInsights(host.server, { directory, now: () => epoch, findBinary: async () => null,
    fetch: async (paseo, id) => { await paseo.agents.ref(id).refresh(); return trajectory(id); }, onChange: () => { const woken = waiting; waiting = []; for (const wake of woken) wake(); }, ...options });
  const until = async <T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> => { for (;;) { const next = new Promise<void>(resolve => { waiting.push(resolve); }), value = await read(); if (done(value)) return value; await next; } };
  const over = (job: { status: string } | null) => !job || !["queued", "collecting", "analyzing"].includes(job.status);
  return {
    suggestionEnd: (jobId: string) => until(async () => (await host.call<{ job: SuggestionJob }>(getInsightSuggestions, { jobId }, {})).job, over),
    reportEnd: (jobId: string) => until(async () => (await host.call<{ job: InsightJob }>(getInsightReport, { jobId }, {})).job, over),
    close: async () => { await close(); await rm(directory, { recursive: true, force: true }); },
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
      const asked = await host.call<SuggestionJob>(startInsightSuggestions, { days: 7, runner }, app.api, { hidden: ["old1"], used });
      assert.equal((await f.suggestionEnd(asked.id)).status, "completed");
    }
    assert.deepEqual([used, own.helpers], [[], []]);
  } finally { await f.close(); }
});

test("a manual request that meets a queued automatic job moves it up and gives it the runner the user picked", async () => {
  const own = daemon(), app = daemon(), directory = await kept({ autoEnabled: true, runner: FAKE() });
  const manager = watchedManager({ directory, now: () => epoch, own: own.api, findBinary: async () => null, fetch: async (_paseo, id) => trajectory(id) });
  try {
    // "a" is being analysed; automatic work, which comes with the plugin's own client from a hook, waits behind it.
    const running = await manager.start(own.api, "a"); await own.started.promise;
    const first = await manager.start(own.api, "b", "auto"), report = await manager.start(own.api, "c", "auto"), set = await manager.suggest(own.api, 30, undefined, "auto");
    const promotedSet = await manager.suggest(callerClient(app.api).paseo, 30, FAKE("picked"));
    const promotedReport = await manager.start(callerClient(app.api).paseo, "c", "manual", undefined, "full", FAKE("picked"));
    assert.deepEqual([[promotedSet.id, promotedSet.trigger], [promotedReport.id, promotedReport.trigger]], [[set.id, "manual"], [report.id, "manual"]]);
    // A caller who may not read the session leaves the waiting job as it is.
    await assert.rejects(manager.start(callerClient(app.api, ["b"]).paseo, "b", "manual", undefined, "full", FAKE("picked")), /b is outside session scope/);
    own.gate.resolve();
    for (const { id } of [running, report, first]) await reached(manager, async () => (await manager.report(id)).job, "completed");
    await reached(manager, async () => (await manager.suggestions(set.id)).job, "completed");
    assert.deepEqual(own.helpers, [{ workspace: "workspace-a", provider: "fake/plain" }, { workspace: "workspace-old1", provider: "fake/picked" },
      { workspace: "workspace-c", provider: "fake/picked" }, { workspace: "workspace-b", provider: "fake/plain" }]);
    assert.equal((await manager.report(first.id)).job?.trigger, "auto"); assert.deepEqual(app.helpers, []);
  } finally { own.gate.resolve(); await manager.close(); await rm(directory, { recursive: true, force: true }); }
});
