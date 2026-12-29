import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import type { PaseoApi } from "@getpaseo/client";
import type { InsightJob, InsightReport } from "../shared/insights";
import { cancelInsightSuggestions, getInsightSuggestions, prepareInsightSuggestions, startInsightSuggestionRequest, startInsightSuggestions, suggestionJobSchema, type SuggestionJob, type SuggestionReport } from "../shared/insight-overview";
import type { SessionTrajectory } from "../shared/trajectory";
import { InsightManager } from "../server/insights";
import { registerInsights } from "../server/insights";
import { InsightStorage } from "../server/insight-storage";
import { deferred, reached, watchedManager } from "./insight-wait";
import { isLegacyPrepareError, startLiveSuggestion, startPreparedOrLegacySuggestion, type LiveSuggestionSubscribe } from "../client/insight-live";

const epoch = Date.parse("2026-09-23T12:00:00Z");
const at = new Date(epoch).toISOString();
const report: InsightReport = { summary: "实现已完成，验证流程有可复用之处", health: "watch", confidence: "high",
  findings: [{ id: "f1", severity: "medium", category: "quality", title: "补齐验证", detail: "缺少回归检查", evidence: ["r3"], recommendation: "新增回归检查" }], strengths: ["变更有明确范围"], nextActions: [], limitations: [] };
const suggestion: SuggestionReport = { headline: "统一跨项目的验证入口", summary: "多个会话均可改进验证流程", themes: [],
  actions: [{ id: "action1", title: "补齐验证入口", why: "减少重复检查", steps: ["确认各项目的检查命令"], scope: "workflow", impact: "high", effort: "small",
    projects: [], evidence: ["R1#f1"], instruction: "完成变更后执行项目规定的验证命令，并报告结果。", task: null }], wins: [], watch: [] };
const seed = (id: string, index = 0): InsightJob => ({ id, agentId: id, agentTitle: id, projectName: "Project",
  createdAt: new Date(epoch - 3600000 - index * 1000).toISOString(), updatedAt: new Date(epoch - 3600000 - index * 1000).toISOString(),
  status: "completed", trigger: "manual", stage: "完成", eligibility: null, coverage: null, report, model: "grok-4.7", effort: "xhigh", usage: null, error: null });
const trajectory = (id: string): SessionTrajectory => ({ agent: { id, title: id, cwd: "/repo", workspaceId: "workspace", archivedAt: null, provider: "fake", model: null, status: "idle", attentionReason: "finished" },
  project: { id: "p", name: "Project", rootPath: "/repo" }, capturedAt: at,
  rows: Array.from({ length: 12 }, (_, i) => ({ ref: `r${i}`, epoch: "e", seqStart: i, seqEnd: i, at, turnId: null, kind: i < 3 ? "user_message" : i < 6 ? "tool_call" : "assistant_message", text: "有据的执行结果", toolName: null, toolStatus: null })),
  coverage: { complete: true, hasOlder: false, hasNewer: false, gap: false, truncated: false, reason: null, projectedItems: 12, characters: 100, pages: 1, firstAt: at, lastAt: at, epoch: "e" },
  counts: { userTurns: 3, tools: 3, assistantMessages: 6, toolFailures: 0, errors: 0, observedTurnIds: 3 }, completionEvidence: { kind: "attention_finished", at } });
const agentRef = (id: string) => ({ refresh: async () => ({ agent: { id, cwd: "/repo", workspaceId: "workspace", title: id, archivedAt: null } }), current: () => null, timeline: { refetch: async () => ({ epoch: "e", window: { minSeq: 0 }, hasOlder: false, hasNewer: false, rows: [] }) } });
const paseoA = { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }), ref: agentRef } } as unknown as PaseoApi;
const paseoB = { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }), ref: agentRef } } as unknown as PaseoApi;
const paseoC = { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }), ref: agentRef } } as unknown as PaseoApi;

async function waitFor(check: () => boolean, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) { if (Date.now() > deadline) throw new Error("condition not reached"); await tick(); }
}
async function fixture(options: ConstructorParameters<typeof InsightManager>[0] = {}) {
  const directory = await mkdtemp(join(tmpdir(), "insight-scope-")); const storage = new InsightStorage(directory);
  const settings = { autoEnabled: false, minTurns: 3, minTools: 3, cooldownHours: 6, runner: { kind: "grok" as const } };
  await storage.saveSettings(settings); await storage.save({ settings, jobs: [seed("old1"), seed("old2", 1)], cooldowns: {}, activity: {}, revision: 1 }); await storage.close();
  const manager = watchedManager({ directory, now: () => epoch, findBinary: async () => "/fake/grok", fetch: async (_p, id) => trajectory(id),
    run: async ({ prompt }) => JSON.stringify(prompt.includes("<reports_data>") ? suggestion : report), ...options });
  return { directory, manager, close: async () => { await manager.close(); await rm(directory, { recursive: true, force: true }); } };
}

test("waitForSuggestion ignores progress updates, resolves only on terminal state, and cleans its abort listener", async () => {
  const gate = deferred<string>(); const f = await fixture({ run: async () => gate.promise });
  try {
    const job = await f.manager.suggest(paseoA, 7);
    const controller = new AbortController(); let added = 0, removed = 0;
    const originalAdd = controller.signal.addEventListener.bind(controller.signal);
    const originalRemove = controller.signal.removeEventListener.bind(controller.signal);
    controller.signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => { added++; return originalAdd(...args); }) as typeof controller.signal.addEventListener;
    controller.signal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => { removed++; return originalRemove(...args); }) as typeof controller.signal.removeEventListener;
    let settled = false;
    const waiting = f.manager.waitForSuggestion(job.id, controller.signal).then(value => { settled = true; return value; });
    // Multiple progress updates occur before the run gate opens; none may wake the waiter early.
    await reached(f.manager, async () => (await f.manager.suggestions(job.id)).job, "analyzing");
    await tick(); await tick();
    assert.equal(settled, false, "progress must not end waitForSuggestion");
    controller.abort();
    const aborted = await waiting;
    assert.equal(aborted?.status, "analyzing");
    assert.ok(added >= 1); assert.equal(removed, added, "every abort listener must be removed when waiting ends");
    gate.resolve(JSON.stringify(suggestion));
    const done = await reached(f.manager, async () => (await f.manager.suggestions(job.id)).job, "completed");
    assert.equal(done.status, "completed");
  } finally { gate.resolve(JSON.stringify(suggestion)); await f.close(); }
});

test("a ticket following a same-window automatic queued job leaves its trigger, runner, clock, paseo, order and count untouched", async () => {
  const reportGate = deferred<string>(), autoGate = deferred<string>();
  const f = await fixture({ run: async ({ prompt }) => {
    if (!prompt.includes("<reports_data>")) return reportGate.promise;
    return autoGate.promise;
  } });
  try {
    // Hold the serial queue with a manual report, then queue an automatic suggestion with its own runner and clock.
    await f.manager.configure(true);
    const holder = await f.manager.start(paseoA, "hold");
    await reached(f.manager, async () => (await f.manager.report(holder.id)).job, "analyzing");
    const autoRunner = { kind: "grok" as const, model: "grok-4.7", effort: "high" as const };
    const auto = await f.manager.suggest(paseoA, 7, autoRunner, "auto", { utcOffsetMinutes: 0 });
    assert.equal(auto.trigger, "auto");
    const entry = () => (f.manager as unknown as { queue: Array<{ kind: string; id: string; paseo: PaseoApi; runner?: unknown; clock?: unknown }> })
      .queue.find(item => item.kind === "suggestion" && item.id === auto.id)!;
    assert.equal(entry().paseo, paseoA);
    assert.deepEqual(entry().runner, autoRunner);
    const autoClock = entry().clock;
    const beforeQueue = (f.manager as unknown as { queue: Array<{ id: string }> }).queue.map(item => item.id);
    const beforeHistory = (await f.manager.suggestions()).history.length;

    // A different account's manual ticket only follows the automatic job: no trigger promotion, no runner or clock
    // replacement, no paseo rebinding, no reorder and no new job.
    f.manager.prepareSuggestionTicket("bob", "req-auto", 7, { kind: "grok", model: "grok-4.7", effort: "low" }, { utcOffsetMinutes: 480 }, true);
    const followed = await f.manager.claimSuggestionTicket(paseoB, "bob", "req-auto");
    assert.equal(followed.id, auto.id);
    assert.equal(followed.trigger, "auto");
    assert.equal("trigger" in followed, true);
    assert.equal(entry().paseo, paseoA, "the auto job's own paseo stays bound");
    assert.deepEqual(entry().runner, autoRunner, "runner is not replaced");
    assert.deepEqual(entry().clock, autoClock, "clock is not replaced");
    assert.deepEqual((f.manager as unknown as { queue: Array<{ id: string }> }).queue.map(item => item.id), beforeQueue, "queue order is unchanged");
    assert.equal((await f.manager.suggestions()).history.length, beforeHistory, "no duplicate job");
    const stored = (await f.manager.suggestions(auto.id)).job!;
    assert.equal(stored.trigger, "auto");

    reportGate.resolve(JSON.stringify(report)); await reached(f.manager, async () => (await f.manager.report(holder.id)).job, "completed");
    autoGate.resolve(JSON.stringify(suggestion));
    const done = await reached(f.manager, async () => (await f.manager.suggestions(auto.id)).job, "completed");
    assert.equal(done.trigger, "auto", "the automatic job keeps its trigger after running");
  } finally { reportGate.resolve(JSON.stringify(report)); autoGate.resolve(JSON.stringify(suggestion)); await f.close(); }
});

test("tickets are one-shot, idempotent, account-isolated, and a reconnect/other caller never steals another queue entry", async () => {
  const gate = deferred<string>(), reportGate = deferred<string>(); let suggestionRuns = 0;
  const f = await fixture({ run: async ({ prompt }) => {
    if (!prompt.includes("<reports_data>")) return reportGate.promise;
    suggestionRuns++; return gate.promise;
  } });
  try {
    // Hold the serial queue with a manual report so both suggestion tickets stay queued.
    const holder = await f.manager.start(paseoA, "hold");
    await reached(f.manager, async () => (await f.manager.report(holder.id)).job, "analyzing");

    const first = f.manager.prepareSuggestionTicket("alice", "req-1", 7, undefined, undefined, true);
    assert.equal(first.live, true);
    const claimedA = await f.manager.claimSuggestionTicket(paseoA, "alice", "req-1");
    const claimedA2 = await f.manager.claimSuggestionTicket(paseoB, "alice", "req-1");
    assert.equal(claimedA.id, claimedA2.id, "reconnect reuses the prepared job");
    const entry = () => (f.manager as unknown as { queue: Array<{ kind: string; id: string; paseo: PaseoApi }> }).queue.find(item => item.kind === "suggestion" && item.id === claimedA.id)!;
    assert.equal(entry().paseo, paseoB, "the owning ticket's reconnect reattaches its own job");

    // Same window already active: another account tracks it and must not rebind its entry.paseo or create a new run.
    const before = (await f.manager.suggestions()).history.length;
    f.manager.prepareSuggestionTicket("bob", "req-bob", 7, undefined, undefined, true);
    const tracked = await f.manager.claimSuggestionTicket(paseoC, "bob", "req-bob");
    assert.equal(tracked.id, claimedA.id);
    assert.equal(entry().paseo, paseoB, "another caller's claim must not steal the queue entry");
    assert.equal((await f.manager.suggestions()).history.length, before, "no duplicate job is created");

    // Unknown/foreign ticket, concurrent same-ID claims and expiration.
    await assert.rejects(f.manager.claimSuggestionTicket(paseoC, "carol", "req-bob"), /不存在或已失效/);
    f.manager.prepareSuggestionTicket("dave", "req-concurrent", 30, undefined, undefined, true);
    const [one, two] = await Promise.all([f.manager.claimSuggestionTicket(paseoC, "dave", "req-concurrent"), f.manager.claimSuggestionTicket(paseoA, "dave", "req-concurrent")]);
    assert.equal(one.id, two.id, "concurrent claims of one requestId are idempotent");
    assert.equal((await f.manager.suggestions()).history.length, before + 1);
  } finally { reportGate.resolve(JSON.stringify(report)); gate.resolve(JSON.stringify(suggestion)); await f.close(); }
  let now = epoch;
  const expired = await fixture({ now: () => now });
  try {
    expired.manager.prepareSuggestionTicket("alice", "req-exp", 7, undefined, undefined, true);
    now += 121_000;
    await assert.rejects(expired.manager.claimSuggestionTicket(paseoA, "alice", "req-exp"), /已过期/);
  } finally { await expired.close(); }
});

test("a subscription keeps the caller-scoped Paseo alive through delayed dequeue, pushes terminal state, and surfaces failure", async () => {
  const make = async (run: NonNullable<ConstructorParameters<typeof InsightManager>[0]>["run"]) => {
    const directory = await mkdtemp(join(tmpdir(), "insight-scope-reg-")); const storage = new InsightStorage(directory);
    const settings = { autoEnabled: false, minTurns: 3, minTools: 3, cooldownHours: 6, runner: { kind: "grok" as const } };
    await storage.saveSettings(settings); await storage.save({ settings, jobs: [seed("old1"), seed("old2", 1)], cooldowns: {}, activity: {}, revision: 1 }); await storage.close();
    const handlers = new Map<string, (input: any, context: any) => any>();
    const server = { paseo: {}, handle: (contract: { name: string }, handler: (input: any, context: any) => any) => { handlers.set(contract.name, handler); }, on: () => () => {} };
    const remove = registerInsights(server as never, { directory, findBinary: async () => "/fake/grok", run, now: () => epoch });
    const livePaseo = { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) } } as unknown as PaseoApi;
    return { directory, handlers, livePaseo, close: async () => { await remove(); await rm(directory, { recursive: true, force: true }); } };
  };
  // Delayed dequeue: the handler stays open (and keeps its subscription scope) until the job reaches a terminal state.
  const gate = deferred<string>(); let runs = 0;
  const delayed = await make(async () => { runs++; return gate.promise; });
  try {
    const prepared = await delayed.handlers.get(prepareInsightSuggestions.name)!({ requestId: "req-live", days: 7 }, { account: { id: "alice" } });
    assert.equal(prepared.live, true);
    const events: SuggestionJob[] = []; const controller = new AbortController();
    const running = delayed.handlers.get(startInsightSuggestionRequest.name)!({ requestId: "req-live" }, {
      paseo: delayed.livePaseo, account: { id: "alice" }, signal: controller.signal,
      push: async (job: SuggestionJob) => { suggestionJobSchema.parse(job); events.push(job); },
    }) as Promise<void>;
    await waitFor(() => runs === 1 && events.length >= 1);
    assert.ok(["queued", "collecting", "analyzing"].includes(events[0].status));
    let resolved = false; void running.then(() => { resolved = true; });
    await tick(); assert.equal(resolved, false, "subscription must remain open while the queued job runs");
    gate.resolve(JSON.stringify(suggestion));
    await running;
    assert.equal(events.at(-1)?.status, "completed");
    assert.equal(events.at(-1)?.report?.headline, suggestion.headline);
  } finally { gate.resolve(JSON.stringify(suggestion)); await delayed.close(); }

  // A runner failure is published as a terminal event, closing the waiter cleanly.
  const failing = await make(async () => { throw new Error("runner exploded"); });
  try {
    await failing.handlers.get(prepareInsightSuggestions.name)!({ requestId: "req-fail", days: 7 }, { account: { id: "alice" } });
    const events: SuggestionJob[] = [];
    await failing.handlers.get(startInsightSuggestionRequest.name)!({ requestId: "req-fail" }, {
      paseo: failing.livePaseo, account: { id: "alice" }, signal: new AbortController().signal,
      push: async (job: SuggestionJob) => { events.push(job); },
    });
    assert.equal(events.at(-1)?.status, "failed");
    assert.match(events.at(-1)?.error ?? "", /runner exploded/);
  } finally { await failing.close(); }
});

test("prepare falls back to the old RPC only for an absent method, never for permission denials or timeouts", async () => {
  let legacy = 0, live = 0;
  const prepared = { requestId: "r1", live: true };
  const result = await startPreparedOrLegacySuggestion(async () => prepared, async () => { legacy++; return "legacy"; }, async id => { live++; assert.equal(id, "r1"); return "live"; });
  assert.equal(result, "live"); assert.deepEqual([legacy, live], [0, 1]);
  const legacyResult = await startPreparedOrLegacySuggestion(async () => { throw new Error("Plugin paseo-plugins does not contribute RPC observatory.insights.suggest-prepare"); },
    async () => { legacy++; return "legacy"; }, async () => { live++; return "live"; });
  assert.equal(legacyResult, "legacy");
  const noLive = await startPreparedOrLegacySuggestion(async () => ({ requestId: "r2", live: false }), async () => "legacy", async () => "live");
  assert.equal(noLive, "legacy");
  let started = false;
  await assert.rejects(startPreparedOrLegacySuggestion(async () => { throw Object.assign(new Error("Session is not authorized"), { code: "access_denied" }); },
    async () => { started = true; return "legacy"; }, async () => "live"), /not authorized/);
  await assert.rejects(startPreparedOrLegacySuggestion(async () => { throw new Error("timeout"); }, async () => { started = true; return "legacy"; }, async () => "live"), /timeout/);
  assert.equal(started, false, "permission/timeout must not silently retry through the legacy RPC");
  assert.equal(isLegacyPrepareError(new Error("Unknown RPC method: observatory.insights.suggest-prepare")), true);
  assert.equal(isLegacyPrepareError(new Error("Plugin x does not contribute RPC observatory.insights.suggest-prepare")), true);
  assert.equal(isLegacyPrepareError(new Error("Daemon client closed")), false);
  assert.equal(isLegacyPrepareError(new Error("observatory.insights.suggest-prepare is not supported")), false, "broad not supported must not fall back");
  assert.equal(isLegacyPrepareError(new Error("RPC method not found: observatory.insights.other")), false, "unrelated missing method must not fall back");
});

test("one-shot subscription releases on terminal, error or close and handles synchronous events", () => {
  const terminal: SuggestionJob = {
    id: "s1", createdAt: at, updatedAt: at, status: "completed", trigger: "manual", stage: "done",
    window: { days: 7, from: at, to: at, reports: 2, findings: 0, agents: 0 }, runner: { kind: "grok", label: "Grok", provider: null, model: "m", thinkingOptionId: null, modeId: null, sessionAgentId: null },
    usage: null, error: null, report: suggestion, basis: [],
  };
  const progress: SuggestionJob = { ...terminal, status: "analyzing", report: null };
  let released = 0, done = 0, errors = 0;
  const subscribe: LiveSuggestionSubscribe = (_input, onEvent, options) => {
    const handle = Object.assign(() => { released++; }, { release: async () => { released++; }, ready: Promise.resolve() });
    queueMicrotask(() => { onEvent(progress); onEvent(terminal); });
    return handle;
  };
  startLiveSuggestion({ input: { requestId: "r", days: 7 }, subscribe, onUpdate: () => {}, onDone: () => { done++; }, onError: () => { errors++; } });
  assert.equal(done, 0);
  let closed = 0;
  const syncSubscribe: LiveSuggestionSubscribe = (_input, onEvent) => {
    let release = 0;
    const handle = Object.assign(() => { release++; released++; }, { release: async () => { release++; released++; }, ready: Promise.resolve() });
    onEvent(terminal);
    (handle as unknown as { syncRelease: number }).syncRelease = release;
    return handle;
  };
  startLiveSuggestion({ input: { requestId: "r2", days: 7 }, subscribe: syncSubscribe, onUpdate: () => {}, onDone: () => { done++; }, onError: () => { closed++; } });
  assert.equal(done, 1); // a synchronous terminal event completes before subscribe() returns
  const errorSubscribe: LiveSuggestionSubscribe = (_input, _onEvent, options) => {
    const handle = Object.assign(() => { released++; }, { release: async () => { released++; }, ready: Promise.resolve() });
    queueMicrotask(() => options?.onClosed?.({ error: new Error("closed early") }));
    return handle;
  };
  startLiveSuggestion({ input: { requestId: "r3", days: 7 }, subscribe: errorSubscribe, onUpdate: () => {}, onDone: () => {}, onError: () => { errors++; } });
  return tick().then(() => tick()).then(() => {
    assert.equal(done, 2); assert.equal(errors, 1); assert.equal(closed, 0);
    assert.ok(released >= 3, "each finished subscription releases its handle once");
  });
});

test("a manual report and a subscription suggestion share one serial queue without rebinding the report's context", async () => {
  const releaseReport = deferred<string>(), releaseSuggestion = deferred<string>(); const order: string[] = [];
  const directory = await mkdtemp(join(tmpdir(), "insight-scope-queue-")); const storage = new InsightStorage(directory);
  const settings = { autoEnabled: false, minTurns: 3, minTools: 3, cooldownHours: 6, runner: { kind: "grok" as const } };
  await storage.saveSettings(settings); await storage.save({ settings, jobs: [seed("old1"), seed("old2", 1)], cooldowns: {}, activity: {}, revision: 1 }); await storage.close();
  const handlers = new Map<string, (input: any, context: any) => any>();
  const server = { paseo: {}, handle: (contract: { name: string }, handler: (input: any, context: any) => any) => { handlers.set(contract.name, handler); }, on: () => () => {} };
  const remove = registerInsights(server as never, { directory, now: () => epoch, findBinary: async () => "/fake/grok", fetch: async (_p, id) => trajectory(id),
    run: async ({ prompt }) => { order.push(prompt.includes("<reports_data>") ? "suggestion" : "report"); return prompt.includes("<reports_data>") ? releaseSuggestion.promise : releaseReport.promise; } });
  try {
    // Manual report first (via its RPC), then a manual suggestion subscription behind it in the same serial queue.
    const reportJob = await handlers.get("observatory.insights.start")!({ agentId: "manual-report", mode: "full" }, { paseo: paseoA, account: { id: "alice" } }) as InsightJob;
    await waitFor(() => order.length === 1);
    await handlers.get(prepareInsightSuggestions.name)!({ requestId: "req-queue", days: 7 }, { account: { id: "alice" } });
    const events: SuggestionJob[] = [];
    const running = handlers.get(startInsightSuggestionRequest.name)!({ requestId: "req-queue" }, {
      paseo: paseoB, account: { id: "alice" }, signal: new AbortController().signal,
      push: async (job: SuggestionJob) => { events.push(job); },
    }) as Promise<void>;
    await tick();
    assert.equal(events.length, 1, "the suggestion is registered behind the running report");
    assert.equal(events[0].status, "queued");
    releaseReport.resolve(JSON.stringify(report));
    await waitFor(() => order.length === 2);
    assert.deepEqual(order, ["report", "suggestion"], "one serial queue runs the manual report before the suggestion");
    releaseSuggestion.resolve(JSON.stringify(suggestion));
    await running;
    assert.equal(events.at(-1)?.status, "completed");
  } finally {
    releaseReport.resolve(JSON.stringify(report)); releaseSuggestion.resolve(JSON.stringify(suggestion));
    await remove(); await rm(directory, { recursive: true, force: true });
  }
});

test("older hosts without server.paseo register only the old RPC path and report live:false", async () => {
  const directory = await mkdtemp(join(tmpdir(), "insight-scope-old-")); const storage = new InsightStorage(directory);
  const settings = { autoEnabled: false, minTurns: 3, minTools: 3, cooldownHours: 6, runner: { kind: "grok" as const } };
  await storage.saveSettings(settings); await storage.save({ settings, jobs: [seed("old1"), seed("old2", 1)], cooldowns: {}, activity: {}, revision: 1 }); await storage.close();
  const handlers = new Map<string, (input: any, context: any) => any>();
  const server = { handle: (contract: { name: string }, handler: (input: any, context: any) => any) => { handlers.set(contract.name, handler); }, on: () => () => {} };
  const remove = registerInsights(server as never, { directory, now: () => epoch, findBinary: async () => "/fake/grok" });
  try {
    assert.equal(handlers.has(startInsightSuggestionRequest.name), false, "subscriptions must not be registered where old hosts dispatch them as RPCs");
    const prepared = await handlers.get(prepareInsightSuggestions.name)!({ requestId: "old-1", days: 7 }, { account: { id: "alice" } });
    assert.equal(prepared.live, false);
    const queued = await handlers.get("observatory.insights.suggest")!({ days: 7 }, { paseo: paseoA, account: { id: "alice" } }) as SuggestionJob;
    assert.equal((await handlers.get("observatory.insights.suggestions")!({ jobId: queued.id }, { paseo: paseoA, account: { id: "alice" } })).job.id, queued.id);
  } finally { await remove(); await rm(directory, { recursive: true, force: true }); }
});

test("real runner registry: closed RPC context fails profile catalog with Daemon client closed, while the subscription keeps it alive through the delayed catalog", async () => {
  const profile = { id: "reader", name: "Profile Reader", provider: "claude", model: "m", modeId: "ask" };
  const catalogConfig = { config: { providers: { claude: { enabled: true } }, agentProfiles: [profile] } };
  const snapshot = { entries: [{ provider: "claude", label: "Claude Code", status: "ready", enabled: true, modes: [{ id: "ask", label: "Ask" }], models: [] }] };
  const make = async (run: NonNullable<ConstructorParameters<typeof InsightManager>[0]>["run"]) => {
    const directory = await mkdtemp(join(tmpdir(), "insight-scope-catalog-")); const storage = new InsightStorage(directory);
    const settings = { autoEnabled: false, minTurns: 3, minTools: 3, cooldownHours: 6, runner: { kind: "profile" as const, profileId: "reader" } };
    await storage.saveSettings(settings); await storage.save({ settings, jobs: [seed("old1"), seed("old2", 1)], cooldowns: {}, activity: {}, revision: 1 }); await storage.close();
    const handlers = new Map<string, (input: any, context: any) => any>();
    const server = { paseo: {}, handle: (contract: { name: string }, handler: (input: any, context: any) => any) => { handlers.set(contract.name, handler); }, on: () => () => {} };
    const remove = registerInsights(server as never, { directory, findBinary: async () => null, run, now: () => epoch });
    return { directory, handlers, remove, close: async () => { await remove(); await rm(directory, { recursive: true, force: true }); } };
  };

  // RPC path: the handler returns the queued job and its caller-scoped Paseo closes before the delayed catalog resolves.
  const rpcGate = deferred<void>(); let rpcClosed = false, rpcConfigs = 0, rpcSnapshots = 0;
  const rpcPaseo = {
    config: { get: async () => { rpcConfigs++; await rpcGate.promise; if (rpcClosed) throw new Error("Daemon client closed"); return catalogConfig; } },
    providers: { snapshot: async () => { rpcSnapshots++; await rpcGate.promise; if (rpcClosed) throw new Error("Daemon client closed"); return snapshot; } },
  } as unknown as PaseoApi;
  const rpc = await make(async () => JSON.stringify(suggestion));
  try {
    const queued = await rpc.handlers.get(startInsightSuggestions.name)!({ days: 7, runner: { kind: "profile", profileId: "reader" } },
      { paseo: rpcPaseo, account: { id: "alice" } }) as SuggestionJob;
    rpcClosed = true; rpcGate.resolve();
    let failed: SuggestionJob | null = null;
    for (let i = 0; i < 2000 && !failed; i++) {
      const { job } = await rpc.handlers.get("observatory.insights.suggestions")!({ jobId: queued.id }, { paseo: rpcPaseo, account: { id: "alice" } });
      if (job?.status === "failed") failed = job; else await tick();
    }
    assert.equal(rpcConfigs, 1); assert.equal(rpcSnapshots, 1);
    assert.ok(failed, "the queued suggestion must reach a terminal failure");
    assert.match(failed!.error ?? "", /Daemon client closed/);
  } finally { rpcClosed = true; rpcGate.resolve(); await rpc.close(); }

  // Subscription path: the scope survives the delayed catalog, resolves the profile, then fails at the known next step.
  const liveGate = deferred<void>(); let liveConfigs = 0, liveSnapshots = 0, nextStepRefs = 0, liveScopeClosed = false;
  const liveClosed = () => { if (liveScopeClosed) throw new Error("Daemon client closed"); };
  const livePaseo = {
    config: { get: async () => { liveConfigs++; await liveGate.promise; liveClosed(); return catalogConfig; } },
    providers: { snapshot: async () => { liveSnapshots++; await liveGate.promise; liveClosed(); return snapshot; } },
    agents: { ref: () => { liveClosed(); nextStepRefs++; return { refresh: async () => { liveClosed(); throw new Error("known next-step failure"); } }; } },
  } as unknown as PaseoApi;
  const live = await make(async () => JSON.stringify(suggestion));
  try {
    const prepared = await live.handlers.get(prepareInsightSuggestions.name)!({ requestId: "req-catalog", days: 7, runner: { kind: "profile", profileId: "reader" } }, { account: { id: "alice" } });
    assert.equal(prepared.live, true);
    const events: SuggestionJob[] = [];
    const running = live.handlers.get(startInsightSuggestionRequest.name)!({ requestId: "req-catalog" }, {
      paseo: livePaseo, account: { id: "alice" }, signal: new AbortController().signal,
      push: async (job: SuggestionJob) => { events.push(job); },
    }) as Promise<void>;
    // The SDK releases the subscription's scoped Paseo as soon as its async handler resolves.
    void running.then(() => { liveScopeClosed = true; }, () => { liveScopeClosed = true; });
    await waitFor(() => liveConfigs === 1 && liveSnapshots === 1 && events.length === 1);
    let resolved = false; void running.then(() => { resolved = true; });
    await tick(); assert.equal(resolved, false, "the subscription stays open while the profile catalog is delayed");
    assert.equal(nextStepRefs, 0, "no next step runs until the delayed catalog resolves");
    liveGate.resolve();
    await running;
    assert.equal(nextStepRefs, 1, "the catalog passed and the run reached the next step");
    assert.equal(events.at(-1)?.status, "failed");
    assert.equal(events.at(-1)?.runner.label, "Profile Reader", "the profile catalog was resolved through the kept-alive scope");
    assert.ok((events.at(-1)?.error ?? "").length > 0);
  } finally { liveGate.resolve(); await live.close(); }
});

test("canceling a running suggestion keeps the subscription open until the bounded archive completes, including late helper creation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "insight-scope-cancel-")); const storage = new InsightStorage(directory);
  const settings = { autoEnabled: false, minTurns: 3, minTools: 3, cooldownHours: 6, runner: { kind: "profile" as const, profileId: "reader" } };
  await storage.saveSettings(settings); await storage.save({ settings, jobs: [seed("old1"), seed("old2", 1)], cooldowns: {}, activity: {}, revision: 1 }); await storage.close();
  const handlers = new Map<string, (input: any, context: any) => any>();
  const server = { paseo: {}, handle: (contract: { name: string }, handler: (input: any, context: any) => any) => { handlers.set(contract.name, handler); }, on: () => () => {} };
  const remove = registerInsights(server as never, { directory, findBinary: async () => null, now: () => epoch });
  const creating = deferred<unknown>(), archiveStarted = deferred<void>(), releaseArchive = deferred<void>();
  let runs = 0, archives = 0, archiveSawClosed = false, scopeClosed = false;
  const helper = {
    id: "helper-1", current: () => null, refresh: async () => ({ agent: { id: "helper-1" } }),
    waitForFinish: async () => ({ status: "idle", final: null, error: null, lastMessage: JSON.stringify(suggestion) }),
    run: async () => ({ status: "idle", final: null, error: null, lastMessage: "" }), respondToPermission: async () => ({}),
    archive: async () => {
      archives++; archiveStarted.resolve();
      if (scopeClosed) archiveSawClosed = true;
      await releaseArchive.promise;
      return { archivedAt: at };
    },
  };
  const closed = () => { if (scopeClosed) throw new Error("Daemon client closed"); };
  const livePaseo = {
    config: { get: async () => ({ config: { providers: { claude: { enabled: true } }, agentProfiles: [{ id: "reader", name: "Reader", provider: "claude", model: "m" }] } }) },
    providers: { snapshot: async () => ({ entries: [{ provider: "claude", label: "Claude Code", status: "ready", enabled: true, modes: [{ id: "ask", label: "Ask" }], models: [] }] }) },
    agents: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
      ref: (id: string) => ({ refresh: async () => { closed(); runs++; return { agent: { id, cwd: "/repo", workspaceId: "w", title: id } }; } }),
    },
    workspaces: { ref: () => ({ agents: { create: async () => { closed(); runs++; return creating.promise; } } }) },
  } as unknown as PaseoApi;
  try {
    await handlers.get(prepareInsightSuggestions.name)!({ requestId: "req-cancel", days: 7 }, { account: { id: "alice" } });
    const events: SuggestionJob[] = [];
    const running = handlers.get(startInsightSuggestionRequest.name)!({ requestId: "req-cancel" }, {
      paseo: livePaseo, account: { id: "alice" }, signal: new AbortController().signal,
      push: async (job: SuggestionJob) => { events.push(job); },
    }) as Promise<void>;
    // The SDK releases the subscription's scoped Paseo only once its async handler resolves.
    void running.then(() => { scopeClosed = true; }, () => { scopeClosed = true; });
    await waitFor(() => events.length === 1);
    // Wait until the structured runner is creating its helper, then cancel while that creation is still pending.
    await waitFor(() => runs >= 1);
    const canceled = await handlers.get(cancelInsightSuggestions.name)!({ jobId: events[0].id }, { paseo: livePaseo, account: { id: "alice" } }) as SuggestionJob;
    assert.equal(canceled.status, "canceled");
    await tick(); await tick();
    let stillOpen = false; void running.then(() => { stillOpen = true; });
    await tick(); assert.equal(stillOpen, false, "subscription must not release its scoped Paseo while cleanup is pending");
    assert.equal(archives, 0, "the helper is created after cancellation and only then archived");
    creating.resolve(helper);
    await archiveStarted.promise;
    assert.equal(archives, 1);
    let closedNow = false; void running.then(() => { closedNow = true; });
    await tick(); assert.equal(closedNow, false, "still waiting for the bounded archive to finish");
    releaseArchive.resolve();
    await running;
    assert.equal(archiveSawClosed, false, "archive ran while the caller-scoped Paseo was still alive");
    assert.equal(events.at(-1)?.status, "canceled");
    assert.equal(events.at(-1)?.report, null);
  } finally { creating.resolve(helper); releaseArchive.resolve(); await remove(); await rm(directory, { recursive: true, force: true }); }

  // A queued (not yet executing) suggestion is canceled immediately: no cleanup phase and no extra wait.
  const queued = await mkdtemp(join(tmpdir(), "insight-scope-qcancel-")); const qstorage = new InsightStorage(queued);
  const qsettings = { autoEnabled: false, minTurns: 3, minTools: 3, cooldownHours: 6, runner: { kind: "grok" as const } };
  await qstorage.saveSettings(qsettings); await qstorage.save({ settings: qsettings, jobs: [seed("old1"), seed("old2", 1)], cooldowns: {}, activity: {}, revision: 1 }); await qstorage.close();
  const qhandlers = new Map<string, (input: any, context: any) => any>();
  const qserver = { paseo: {}, handle: (contract: { name: string }, handler: (input: any, context: any) => any) => { qhandlers.set(contract.name, handler); }, on: () => () => {} };
  const gate = deferred<string>();
  const qremove = registerInsights(qserver as never, { directory: queued, now: () => epoch, findBinary: async () => "/fake/grok", fetch: async (_p, id) => trajectory(id),
    run: async () => gate.promise });
  try {
    const hold = await qhandlers.get("observatory.insights.start")!({ agentId: "hold", mode: "full" }, { paseo: paseoA, account: { id: "alice" } }) as InsightJob;
    await waitFor(() => true);
    await qhandlers.get(prepareInsightSuggestions.name)!({ requestId: "req-qcancel", days: 7 }, { account: { id: "alice" } });
    const qevents: SuggestionJob[] = [];
    const qrunning = qhandlers.get(startInsightSuggestionRequest.name)!({ requestId: "req-qcancel" }, {
      paseo: paseoB, account: { id: "alice" }, signal: new AbortController().signal, push: async (job: SuggestionJob) => { qevents.push(job); },
    }) as Promise<void>;
    await waitFor(() => qevents.length === 1);
    assert.equal(qevents[0].status, "queued");
    let resolved = false; void qrunning.then(() => { resolved = true; });
    const before = Date.now();
    await qhandlers.get(cancelInsightSuggestions.name)!({ jobId: qevents[0].id }, { paseo: paseoB, account: { id: "alice" } });
    await qrunning;
    assert.equal(resolved, true);
    assert.ok(Date.now() - before < 1000, "a queued cancel ends without waiting for any executor cleanup");
    assert.equal(qevents.at(-1)?.status, "canceled");
    gate.resolve(JSON.stringify(report));
    const holdDeadline = Date.now() + 3000;
    while ((await qhandlers.get("observatory.insights.report")!({ jobId: hold.id }, { paseo: paseoA })).job?.status !== "completed" && Date.now() < holdDeadline) await tick();
  } finally { gate.resolve(JSON.stringify(report)); await qremove(); await rm(queued, { recursive: true, force: true }); }
});

test("a disconnect during an in-flight call cannot migrate it: the job converges to failed and reconnecting never starts a second run", async () => {
  const directory = await mkdtemp(join(tmpdir(), "insight-scope-reconnect-")); const storage = new InsightStorage(directory);
  const settings = { autoEnabled: false, minTurns: 3, minTools: 3, cooldownHours: 6, runner: { kind: "profile" as const, profileId: "reader" } };
  await storage.saveSettings(settings); await storage.save({ settings, jobs: [seed("old1"), seed("old2", 1)], cooldowns: {}, activity: {}, revision: 1 }); await storage.close();
  const handlers = new Map<string, (input: any, context: any) => any>();
  const server = { paseo: {}, handle: (contract: { name: string }, handler: (input: any, context: any) => any) => { handlers.set(contract.name, handler); }, on: () => () => {} };
  const remove = registerInsights(server as never, { directory, findBinary: async () => null, now: () => epoch });
  const refreshGate = deferred<void>(); let runs = 0, firstClosed = false, secondClaims = 0;
  const makePaseo = (isFirst: boolean) => ({
    config: { get: async () => ({ config: { providers: { claude: { enabled: true } }, agentProfiles: [{ id: "reader", name: "Reader", provider: "claude", model: "m" }] } }) },
    providers: { snapshot: async () => ({ entries: [{ provider: "claude", label: "Claude Code", status: "ready", enabled: true, modes: [{ id: "ask", label: "Ask" }], models: [] }] }) },
    agentsRef: () => ({ refresh: async () => { runs++; await refreshGate.promise; if (isFirst && firstClosed) throw new Error("Daemon client closed"); return { agent: { id: "old1", cwd: "/repo", workspaceId: "w", title: "old1" } }; } }),
    agents: {
      list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
      ref: (id: string) => ({ refresh: async () => { runs++; await refreshGate.promise; if (isFirst && firstClosed) throw new Error("Daemon client closed"); return { agent: { id, cwd: "/repo", workspaceId: "w", title: id } }; } }),
    },
  }) as unknown as PaseoApi;
  try {
    await handlers.get(prepareInsightSuggestions.name)!({ requestId: "req-drop", days: 7 }, { account: { id: "alice" } });
    const controller = new AbortController();
    const events: SuggestionJob[] = [];
    const first = handlers.get(startInsightSuggestionRequest.name)!({ requestId: "req-drop" }, {
      paseo: makePaseo(true), account: { id: "alice" }, signal: controller.signal, push: async (job: SuggestionJob) => { events.push(job); },
    }) as Promise<void>;
    const deadline = Date.now() + 3000; while (runs === 0 && Date.now() < deadline) await tick();
    assert.ok(runs >= 1, "the in-flight call started");
    // Disconnect: abort the subscription and close the first scoped Paseo while its refresh is still in flight.
    firstClosed = true; controller.abort(); refreshGate.resolve();
    await first;
    // Reconnect with the same ticket: it must only observe the same job; no second job or run is created.
    await handlers.get(prepareInsightSuggestions.name)!({ requestId: "req-drop", days: 7 }, { account: { id: "alice" } });
    const reconnectEvents: SuggestionJob[] = [];
    const second = handlers.get(startInsightSuggestionRequest.name)!({ requestId: "req-drop" }, {
      paseo: makePaseo(false), account: { id: "alice" }, signal: new AbortController().signal, push: async (job: SuggestionJob) => { reconnectEvents.push(job); secondClaims++; },
    }) as Promise<void>;
    await second;
    assert.equal(secondClaims >= 1, true);
    assert.equal(reconnectEvents[0].id, events[0].id, "the reconnect follows the same job");
    assert.equal((await handlers.get(getInsightSuggestions.name)!({ jobId: events[0].id }, { paseo: makePaseo(false) })).job?.status, "failed");
    assert.equal(runs, 1, "the in-flight call was not retried or migrated; only one run happened");
  } finally { refreshGate.resolve(); await remove(); await rm(directory, { recursive: true, force: true }); }
});
