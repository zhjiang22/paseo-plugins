import assert from "node:assert/strict";
import test from "node:test";
import type { PaseoApi, PaseoAgent, PaseoAgentHandle, PaseoAgentRunResult, PaseoAgentCreateOptions } from "@getpaseo/client";
import type { AgentMode } from "@getpaseo/protocol/agent-types";
import { z } from "zod";
import { insightClaimsReportSchema, insightReportSchema, listInsightModels, listInsightRunners } from "../shared/insights";
import { suggestionReportSchema } from "../shared/insight-overview";
import { recapOutputSchema } from "../server/recap-prompt";
import { bindTranslator, createTranslator } from "../shared/i18n";
import en from "../shared/locales/en.json";
import kitEn from "../shared/locales/kit/en.json";
import zh from "../shared/locales/zh-CN.json";
import kitZh from "../shared/locales/kit/zh-CN.json";
import { InsightReportError, extractInsightJson } from "../server/insight-analysis";
import { BUILTIN_INSIGHT_RUNNER, INSIGHT_PERMISSION_MESSAGE, InsightRunnerRegistry, NO_RUNNER_ERROR, cleanupInsightAgents, filterInsightFeatures, insightAnalysisMode, isInsightAgent, plainJsonPrompt, refusesOutputSchema, runPaseoStructured, type InsightRunnerPlan, type PaseoStructuredRunOptions } from "../server/insight-runner";

const mode = (id: string, extra: Record<string, unknown> = {}): AgentMode => ({ id, label: id, ...extra });
const entry = (provider: string, extra: Record<string, unknown> = {}) => ({ provider, label: provider, status: "ready", enabled: true, modes: [mode("ask")], models: [], ...extra });
function catalogFixture(entries: unknown[], profiles: unknown[] = [], extra: Record<string, unknown> = {}, configProviders: Record<string, unknown> = {}) {
  let now = 0, configs = 0, snapshots = 0, binaries = 0;
  const argumentsSeen: unknown[][] = [];
  const paseo = { config: { get: async () => { configs++; return { config: { providers: configProviders, agentProfiles: profiles } }; } }, providers: { snapshot: async (...args: unknown[]) => { snapshots++; argumentsSeen.push(args); return { entries, ...extra }; } } } as unknown as PaseoApi;
  const registry = new InsightRunnerRegistry(paseo, { now: () => now, cacheMs: 1, findBinary: async () => { binaries++; return "/fake/grok"; } });
  return { registry, argumentsSeen, tick(value: number) { now = value; }, counts: () => ({ configs, snapshots, binaries }) };
}

test("runner mode selection only accepts modes that are read-only or ask before every tool", () => {
  const cases: Array<[AgentMode[], string | null, string]> = [
    [[mode("plan")], "plan", "read"], [[mode("ask")], "ask", "read"], [[mode("default", { colorTier: "safe" })], "default", "ask"],
    [[mode("default", { colorTier: "safe" }), mode("ask")], "ask", "read"], [[mode("ask", { isUnattended: true }), mode("default", { colorTier: "safe" })], "default", "ask"],
    [[mode("ask", { colorTier: "dangerous" }), mode("plan")], "plan", "read"],
    // Claude Code: plan, Always Ask (safe), accept edits, auto, bypass.
    [[mode("plan", { colorTier: "planning" }), mode("default", { colorTier: "safe" }), mode("acceptEdits", { colorTier: "moderate" }), mode("auto", { colorTier: "moderate" }), mode("bypassPermissions", { colorTier: "dangerous", isUnattended: true })], "default", "ask"],
    // ACP agents list modes without tiers: a "default" or "agent" mode may edit without asking, so their plan mode is used.
    [[mode("agent"), mode("plan")], "plan", "read"], [[mode("default"), mode("plan"), mode("auto"), mode("yolo")], "plan", "read"], [[mode("build", { colorTier: "moderate" }), mode("plan", { colorTier: "planning" })], "plan", "read"],
  ];
  for (const [modes, modeId, access] of cases) assert.deepEqual(insightAnalysisMode(modes), { modeId, access }, JSON.stringify(modes));
  // Codex and providers that extend it: create_agent rejects its unlisted read-only preset, so the default mode runs in a read-only sandbox without approvals.
  const codexModes = [mode("auto", { colorTier: "moderate" }), mode("auto-review", { colorTier: "moderate" }), mode("full-access", { colorTier: "dangerous", isUnattended: true })];
  assert.deepEqual(insightAnalysisMode(codexModes, { codex: true }), { modeId: "auto", access: "read", providerOptions: { sandbox_mode: "read-only", approval_policy: "never" } });
  // The same mode ids from another provider prove nothing: Codex's sandbox options are only sent to Codex.
  assert.deepEqual(insightAnalysisMode(codexModes), { modeId: null, access: "ask", unsafe: true });
  // No listed modes: create_agent would inherit the analysed Agent's mode (often unattended), so it is refused.
  assert.deepEqual(insightAnalysisMode([]), { modeId: null, access: "ask", unsafe: true });
  for (const modes of [[mode("yolo", { isUnattended: true })], [mode("default")], [mode("agent"), mode("auto")]]) assert.deepEqual(insightAnalysisMode(modes), { modeId: null, access: "ask", unsafe: true });
});

test("runner features are an allowlist: speed and reasoning switches stay, anything that grants access does not", () => {
  assert.deepEqual(filterInsightFeatures({ fast_mode: true, service_tier: "fast", fast: "on", reasoning_effort: "high", autoAccept: true, auto_accept: true, YOLO: true, bypassPermissions: true, fullAccess: true,
    autoApprove: true, skipPermissions: true, permissionMode: "bypassPermissions", unattended: true, plan_mode: true, agent: "reviewer", sandbox: "off" }),
    { fast_mode: true, service_tier: "fast", fast: "on", reasoning_effort: "high" });
  // Only plain values pass; switching auto-accept off is always allowed.
  assert.deepEqual(filterInsightFeatures({ fast_mode: { nested: true }, service_tier: "x".repeat(200), auto_accept: false }), { auto_accept: false });
  assert.deepEqual(filterInsightFeatures(), {});
});

test("runner registry resolves profiles and defaults and shares a minimum sixty-second cache without cwd probes", async () => {
  const f = catalogFixture([entry("custom", { label: "Codex", modes: [mode("auto"), mode("full-access")], models: [{ provider: "custom", id: "m", label: "Model M", isDefault: true, thinkingOptions: [{ id: "high", label: "High", isDefault: true }] }] })],
    [{ id: "p", name: "Reviewer", provider: "custom", modeId: "full-access", notes: "a".repeat(500), featureValues: { fast_mode: true, yolo: true } }], {}, { custom: { extends: "codex" } });
  assert.deepEqual((await f.registry.resolve({ kind: "grok" })).info, BUILTIN_INSIGHT_RUNNER); assert.deepEqual(f.counts(), { configs: 0, snapshots: 0, binaries: 0 });
  const [profile, direct, runners, models] = await Promise.all([f.registry.resolve({ kind: "profile", profileId: "p" }), f.registry.resolve({ kind: "provider", provider: "custom", model: null, thinkingOptionId: null }), f.registry.runners(), f.registry.models("custom")]);
  assert.equal(profile.info.label, "Reviewer"); assert.equal(profile.info.modeId, "auto"); assert.deepEqual(profile.providerOptions, { sandbox_mode: "read-only", approval_policy: "never" }); assert.equal(profile.model, "m"); assert.equal(profile.effort, "high"); assert.deepEqual(profile.featureValues, { fast_mode: true });
  assert.equal(direct.info.label, "Codex · custom · Model M · High"); assert.equal(runners.profiles[0].detail?.length, 400); assert.equal(runners.profiles[0].thinkingLabel, "High");
  assert.ok(listInsightRunners.output.safeParse(runners).success); assert.ok(listInsightModels.output.safeParse(models).success);
  assert.deepEqual(f.counts(), { configs: 1, snapshots: 1, binaries: 1 }); assert.deepEqual(f.argumentsSeen, [[]]);
  f.tick(59_999); await f.registry.runners(); assert.deepEqual(f.counts(), { configs: 1, snapshots: 1, binaries: 1 });
  f.tick(60_000); await f.registry.runners(); assert.deepEqual(f.counts(), { configs: 2, snapshots: 2, binaries: 2 });
});

test("auto runs the Grok CLI when it is installed, otherwise Claude Code, Codex, then providers that extend them", async () => {
  const withGrok = catalogFixture([entry("claude", { label: "Claude Code", modes: [mode("default", { colorTier: "safe" })] })]);
  assert.deepEqual((await withGrok.registry.resolve({ kind: "auto" })).info, BUILTIN_INSIGHT_RUNNER);
  const grokRunners = await withGrok.registry.runners();
  assert.deepEqual([grokRunners.auto.runner, grokRunners.auto.available, grokRunners.auto.providerLabel, grokRunners.auto.access], [{ kind: "auto" }, true, "现在：Grok 4.7 · xhigh", "none"]);
  assert.ok(listInsightRunners.output.safeParse(grokRunners).success);
  const providers = (entries: unknown[], config: Record<string, unknown> = {}) => {
    const paseo = { config: { get: async () => ({ config: { providers: config, agentProfiles: [] } }) }, providers: { snapshot: async () => ({ entries }) } } as unknown as PaseoApi;
    return new InsightRunnerRegistry(paseo, { findBinary: async () => null });
  };
  const models = [{ provider: "claude", id: "claude-opus-5-5", label: "Opus 5.5", isDefault: true, thinkingOptions: [{ id: "high", label: "high", isDefault: true }] }];
  const claude = await providers([entry("opencode", { modes: [mode("plan")] }), entry("codex", { label: "Codex", modes: [mode("auto"), mode("full-access")] }),
    entry("claude", { label: "Claude Code", modes: [mode("default", { colorTier: "safe" })], models })]).resolve({ kind: "auto" });
  assert.deepEqual([claude.info.kind, claude.info.provider, claude.model, claude.effort, claude.access], ["provider", "claude", "claude-opus-5-5", "high", "ask"]);
  const codex = await providers([entry("opencode", { modes: [mode("plan")] }), entry("codex", { label: "Codex", modes: [mode("auto"), mode("full-access")] }),
    entry("claude", { status: "unavailable" })]).resolve({ kind: "auto" });
  assert.deepEqual([codex.info.provider, codex.info.modeId, codex.providerOptions], ["codex", "auto", { sandbox_mode: "read-only", approval_policy: "never" }]);
  // The built-ins are off; custom providers that extend them are used, Claude-based first. Other providers never are.
  const extendedRegistry = providers([entry("acp-reader", { modes: [mode("plan")] }), entry("codex-team", { modes: [mode("auto"), mode("full-access")] }), entry("claude-team", { modes: [mode("default", { colorTier: "safe" })] }), entry("claude"), entry("codex")],
    { claude: { enabled: false }, codex: { enabled: false }, "claude-team": { extends: "claude" }, "codex-team": { extends: "codex" }, "acp-reader": { extends: "acp" } });
  const extended = await extendedRegistry.resolve({ kind: "auto" });
  assert.equal(extended.info.provider, "claude-team");
  // A custom provider that extends Codex (a proxy or a second account) keeps Codex's read-only sandbox.
  const codexTeam = await extendedRegistry.resolve({ kind: "provider", provider: "codex-team", model: null, thinkingOptionId: null });
  assert.deepEqual([codexTeam.info.modeId, codexTeam.access, codexTeam.providerOptions], ["auto", "read", { sandbox_mode: "read-only", approval_policy: "never" }]);
  const none = providers([entry("acp-reader", { modes: [mode("plan")] }), entry("off", { enabled: false })], { "acp-reader": { extends: "acp" } });
  await assert.rejects(none.resolve({ kind: "auto" }), error => error instanceof Error && error.message === NO_RUNNER_ERROR);
  const empty = await none.runners();
  assert.deepEqual([empty.auto.available, empty.auto.reason], [false, NO_RUNNER_ERROR]);
});

test("right after the daemon starts, the registry waits for provider discovery instead of calling them unusable (2.18)", async () => {
  const loading = [entry("claude", { label: "Claude Code", status: "loading", modes: [] })];
  const ready = [entry("claude", { label: "Claude Code", modes: [mode("default", { colorTier: "safe" })] })];
  let waited = 0;
  const paseo = { config: { get: async () => ({ config: { providers: {}, agentProfiles: [] } }) },
    providers: { snapshot: async () => ({ entries: loading }), waitForReady: async (options: { timeoutMs?: number }) => { waited++; assert.equal(options.timeoutMs, 8_000); return { entries: ready }; } } } as unknown as PaseoApi;
  const resolved = await new InsightRunnerRegistry(paseo, { findBinary: async () => null }).resolve({ kind: "auto" });
  assert.equal(resolved.info.provider, "claude");
  assert.equal(waited, 1);
  // A host without waitForReady, or one whose discovery doesn't finish, keeps the snapshot it has.
  const stuck = { ...paseo, providers: { snapshot: async () => ({ entries: loading }), waitForReady: async () => { throw new Error("timeout"); } } } as unknown as PaseoApi;
  await assert.rejects(new InsightRunnerRegistry(stuck, { findBinary: async () => null }).resolve({ kind: "auto" }));
});

/** A registry whose config reads the test answers one by one, in the order they reached the daemon. */
function answeredCatalog() {
  let now = 0;
  const reads: { answer(): void; fail(message: string): void }[] = [];
  const paseo = { config: { get: () => new Promise((resolve, reject) => { reads.push({ answer: () => resolve({ config: { providers: {}, agentProfiles: [] } }), fail: message => reject(new Error(message)) }); }) },
    providers: { snapshot: async () => ({ entries: [entry("fake", { label: `Fake ${reads.length}` })] }) } } as unknown as PaseoApi;
  const registry = new InsightRunnerRegistry(paseo, { now: () => now, findBinary: async () => null });
  /** The runner's label, which names the read it comes from, or the error. */
  const ask = () => registry.resolve({ kind: "provider", provider: "fake", model: null, thinkingOptionId: null }).then(plan => plan.info.label, (error: Error) => error.message);
  return { reads, ask, tick(value: number) { now = value; } };
}

test("a failed catalog read is not kept: those waiting for it share the error, the next call reads again (#86)", async () => {
  const f = answeredCatalog(), waiting = [f.ask(), f.ask()];
  assert.equal(f.reads.length, 1, "one read for both");
  f.reads[0]!.fail("Daemon client closed");
  const errors = await Promise.all(waiting);
  assert.match(errors[0]!, /Daemon client closed/); assert.equal(errors[1], errors[0]);
  // At once, on the same clock: a retry is a read of its own, and what it finds is kept for a minute as before.
  const again = f.ask(); assert.equal(f.reads.length, 2);
  f.reads[1]!.answer(); assert.match(await again, /^Fake 2/);
  f.tick(59_999); assert.match(await f.ask(), /^Fake 2/); assert.equal(f.reads.length, 2);
  f.tick(60_000); const later = f.ask(); assert.equal(f.reads.length, 3); f.reads[2]!.answer(); assert.match(await later, /^Fake 3/);
});

test("a catalog read that fails after a newer one has started leaves the newer one in place (#86)", async () => {
  const f = answeredCatalog(), old = f.ask();
  bindTranslator(createTranslator("en", [en, kitEn]));
  try {
    const newer = f.ask(); assert.equal(f.reads.length, 2, "the runners are read again in the new language");
    f.reads[0]!.fail("too late"); assert.match(await old, /too late/);
    // Still under way: joined, not started a third time. Then kept.
    const joined = f.ask(); assert.equal(f.reads.length, 2); f.reads[1]!.answer();
    for (const label of [await newer, await joined, await f.ask()]) assert.match(label, /^Fake 2/);
  } finally { bindTranslator(createTranslator("zh-CN", [zh, kitZh])); }
});

test("a daemon that does not answer is asked once per 12 s however often the runner is asked for, and again after that (#86)", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = answeredCatalog();
  for (let round = 1; round <= 3; round++) {
    const polls = [f.ask()];
    for (let second = 0; second < 12; second += 2) { polls.push(f.ask()); assert.equal(f.reads.length, round); t.mock.timers.tick(2_000); }
    const answers = await Promise.all(polls);
    assert.deepEqual([...new Set(answers)].length, 1); assert.doesNotMatch(answers[0]!, /^Fake/);
  }
  // The late answer of a read given up on changes nothing; the first read the daemon answers does.
  f.reads[0]!.answer(); const next = f.ask(); assert.equal(f.reads.length, 4); f.reads[3]!.answer(); assert.match(await next, /^Fake 4/);
});

test("runner registry retains unavailable profiles and cautions providers without read-only access", async () => {
  const f = catalogFixture([entry("disabled"), entry("error", { status: "error", error: "登录失效" }), entry("unavailable", { status: "unavailable" }), entry("default", { modes: [mode("default", { colorTier: "safe" })] })],
    [{ id: "disabled", name: "Disabled", provider: "disabled" }, { id: "missing", name: "Missing", provider: "missing" }, { id: "error", name: "Error", provider: "error" }], {}, { disabled: { enabled: false } });
  const runners = await f.registry.runners();
  assert.equal(runners.profiles.every(profile => !profile.available), true); assert.equal(runners.providers.some(provider => provider.provider === "disabled"), false);
  const caution = runners.providers.find(provider => provider.provider === "default")?.reason ?? "";
  assert.match(caution, /需要审批的工具请求会被自动拒绝/); assert.match(caution, /仍可能执行/); assert.equal(caution.includes("每个工具"), false);
  await assert.rejects(f.registry.resolve({ kind: "profile", profileId: "disabled" }), /停用/); await assert.rejects(f.registry.resolve({ kind: "profile", profileId: "unknown" }), /找不到/);
  await assert.rejects(f.registry.models("error"), /登录失效/); await assert.rejects(f.registry.models("unavailable"), /不可用/);
});

test("providers without listed modes, or with no read-only or ask-first mode, cannot run an analysis", async () => {
  const f = catalogFixture([entry("acp-agent", { modes: [] }), entry("lookalike", { modes: [mode("auto"), mode("full-access")] }), entry("edits", { modes: [mode("default"), mode("auto")] })],
    [{ id: "p", name: "Uses ACP", provider: "acp-agent" }], {}, { "acp-agent": { extends: "acp" }, edits: { extends: "acp" } });
  const runners = await f.registry.runners();
  for (const id of ["acp-agent", "lookalike", "edits"]) {
    const option = runners.providers.find(provider => provider.provider === id);
    assert.equal(option?.available, false, id);
    await assert.rejects(f.registry.resolve({ kind: "provider", provider: id, model: null, thinkingOptionId: null }), /无法启动分析/);
  }
  assert.match(runners.providers.find(provider => provider.provider === "acp-agent")!.reason!, /没有列出权限模式/);
  assert.equal(runners.profiles[0].available, false); await assert.rejects(f.registry.models("acp-agent"), /没有列出权限模式/);
});

test("ACP and OpenCode analyses switch auto-accept off explicitly; a child of an unattended Agent would otherwise inherit it", async () => {
  const f = catalogFixture([entry("acp-agent", { modes: [mode("default"), mode("plan")] }), entry("opencode", { modes: [mode("build"), mode("plan")] }), entry("claude", { modes: [mode("default", { colorTier: "safe" })] }),
    entry("codex", { modes: [mode("auto"), mode("full-access")] })], [{ id: "acp", name: "ACP", provider: "acp-agent", featureValues: { auto_accept: true, fast: "on" } }], {}, { "acp-agent": { extends: "acp" } });
  const acp = await f.registry.resolve({ kind: "profile", profileId: "acp" });
  assert.deepEqual([acp.info.modeId, acp.access, acp.featureValues], ["plan", "read", { fast: "on", auto_accept: false }]);
  assert.deepEqual((await f.registry.resolve({ kind: "provider", provider: "opencode", model: null, thinkingOptionId: null })).featureValues, { auto_accept: false });
  for (const provider of ["claude", "codex"]) assert.deepEqual((await f.registry.resolve({ kind: "provider", provider, model: null, thinkingOptionId: null })).featureValues, {}, provider);
});

test("runner models resolve compact thinking sets and put defaults first within bounds", async () => {
  const compactModels = Array.from({ length: 160 }, (_, i) => ({ id: `m${i}`, label: `Model ${i}`, isDefault: i === 159, thinkingSet: 0 }));
  const f = catalogFixture([], [], { compactSnapshot: { entries: [entry("compact", { models: compactModels })], thinkingSets: [{ options: [{ id: "high", label: "High" }], defaultOptionId: "high" }] } });
  const models = await f.registry.models("compact"); assert.equal(models.models.length, 150); assert.equal(models.models[0].id, "m159");
  assert.deepEqual(models.models[0].thinking, [{ id: "high", label: "High" }]); assert.equal(models.models[0].defaultThinkingOptionId, "high");
  const plan = await f.registry.resolve({ kind: "provider", provider: "compact", model: null, thinkingOptionId: null }); assert.equal(plan.model, "m159"); assert.equal(plan.effort, "high");
});

test("a runner registry tells of a catalog failure in Chinese, on every call that meets one", async () => {
  let requests = 0;
  const paseo = { config: { get: async () => { requests++; throw new Error("offline"); } }, providers: { snapshot: async () => ({ entries: [] }) } } as unknown as PaseoApi;
  const registry = new InsightRunnerRegistry(paseo, { now: () => 0, findBinary: async () => null });
  await assert.rejects(registry.runners(), /无法读取分析执行器列表.*offline/); await assert.rejects(registry.models("a"), /无法读取分析执行器列表.*offline/); assert.equal(requests, 2);
});

test("full catalog models inherit missing thinking options from their compact counterpart", async () => {
  const f = catalogFixture([entry("mixed", { models: [{ provider: "mixed", id: "m", label: "Full label", isDefault: true }] })], [],
    { compactSnapshot: { entries: [entry("mixed", { models: [{ id: "m", label: "Compact label", thinkingSet: 0 }] })], thinkingSets: [{ options: [{ id: "max", label: "Maximum" }], defaultOptionId: "max" }] } });
  const models = await f.registry.models("mixed"); assert.equal(models.models[0].label, "Full label"); assert.deepEqual(models.models[0].thinking, [{ id: "max", label: "Maximum" }]); assert.equal(models.models[0].defaultThinkingOptionId, "max");
});

const outputSchema = z.object({ summary: z.string().min(1) });
const draft7Schema = z.toJSONSchema(outputSchema, { target: "draft-07" });
const plan: InsightRunnerPlan = { info: { kind: "profile", label: "Reviewer", provider: "custom", model: "m", thinkingOptionId: "high", modeId: "auto", sessionAgentId: null }, model: "m", effort: "high", access: "read", featureValues: { fast_mode: true, yolo: true },
  providerOptions: { sandbox_mode: "read-only", approval_policy: "never" } };
function snapshot(extra: Record<string, unknown> = {}): PaseoAgent { return { id: "helper", labels: { "observatory.role": "insight" }, pendingPermissions: [], ...extra } as unknown as PaseoAgent; }
function result(status: PaseoAgentRunResult["status"] = "idle", extra: Partial<PaseoAgentRunResult> = {}): PaseoAgentRunResult { return { status, final: snapshot(), error: null, lastMessage: '{"summary":"有效观察"}', ...extra }; }
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
function runFixture(results: PaseoAgentRunResult[] = [result()]) {
  const created: PaseoAgentCreateOptions[] = [], workspaceCreated: unknown[] = [], denied: unknown[] = [], retry: string[] = [], waits: number[] = [];
  let archived = 0;
  const handle = { id: "helper", current: () => snapshot(), refresh: async () => ({ agent: snapshot(), project: null }), archive: async () => { archived++; return { archivedAt: "2026-09-23T00:00:00Z" }; },
    waitForFinish: async (timeout: number) => { waits.push(timeout); return results.shift() ?? result(); }, run: async (text: string) => { retry.push(text); return results.shift() ?? result(); }, respondToPermission: async (request: unknown) => { denied.push(request); } } as unknown as PaseoAgentHandle;
  const paseo = { agents: { create: async (options: PaseoAgentCreateOptions) => { created.push(options); return handle; } }, workspaces: { ref: (id: string) => ({ agents: { create: async (options: unknown) => { workspaceCreated.push({ id, options }); return handle; } } }) } } as unknown as PaseoApi;
  const options: PaseoStructuredRunOptions<z.infer<typeof outputSchema>> = { paseo, plan, parent: { id: "parent", cwd: "/repo", workspaceId: "workspace", archived: false, title: "Long title ".repeat(20) }, jobId: "job-1", prompt: "证据", systemPrompt: "只读数据", schema: outputSchema, parse: text => outputSchema.parse(extractInsightJson(text)), signal: new AbortController().signal, now: () => 0 };
  return { handle, paseo, options, created, workspaceCreated, denied, retry, waits, archived: () => archived };
}

test("Paseo runner creates one parent-scoped helper with labels, schema and safe settings, then archives it", async () => {
  const f = runFixture([result("idle", { final: snapshot({ lastUsage: { inputTokens: 11, outputTokens: 7, totalCostUsd: 0.02 } }) })]);
  const sessions: string[] = []; const output = await runPaseoStructured({ ...f.options, parent: { ...f.options.parent, workspaceId: null }, onSession: info => { sessions.push(info.sessionAgentId!); } });
  assert.equal(f.created.length, 1); const created = f.created[0];
  assert.equal(created.parent, "parent"); assert.equal(created.cwd, "/repo"); assert.equal(created.title?.length, 60); assert.equal(created.config.provider, "custom/m");
  assert.equal(created.config.modeId, "auto"); assert.deepEqual(created.config.options, { sandbox_mode: "read-only", approval_policy: "never" }); assert.equal(created.config.thinkingOptionId, "high"); assert.deepEqual(created.config.featureValues, { fast_mode: true });
  assert.deepEqual(created.labels, { "observatory.role": "insight", "observatory.job": "job-1", "subagent-notifications": "off" }); assert.equal("autoArchive" in created, false); assert.equal("worktree" in created, false); assert.deepEqual(created.outputSchema, draft7Schema);
  assert.equal(output.value.summary, "有效观察"); assert.equal(output.runner.sessionAgentId, "helper"); assert.deepEqual(output.usage, { inputTokens: 11, outputTokens: 7, costUsd: 0.02 }); assert.deepEqual(sessions, ["helper"]); assert.equal(f.archived(), 1);
});

test("a helper for a live Agent starts in its workspace as its labelled sub-agent, so its prompt isn't wrapped as an Agent message (2.18)", async () => {
  const f = runFixture();
  await runPaseoStructured(f.options);
  assert.equal(f.created.length, 0);
  const made = f.workspaceCreated[0] as { id: string; options: PaseoAgentCreateOptions };
  assert.equal(made.id, "workspace");
  assert.equal("parent" in made.options, false);
  assert.equal(made.options.prompt, plainJsonPrompt("证据", outputSchema));
  assert.deepEqual(made.options.labels, { "observatory.role": "insight", "observatory.job": "job-1", "subagent-notifications": "off", "paseo.parent-agent-id": "parent" });
  assert.equal(f.archived(), 1);
});

test("Paseo runner never creates a helper without a verified restricted mode", async () => {
  for (const unsafePlan of [{ ...plan, info: { ...plan.info, modeId: null } }, { ...plan, access: "none" as const }]) {
    const f = runFixture();
    await assert.rejects(runPaseoStructured({ ...f.options, plan: unsafePlan }), /受限模式/);
    assert.equal(f.created.length, 0); assert.equal(f.workspaceCreated.length, 0);
  }
  const f = runFixture(); await runPaseoStructured({ ...f.options, parent: { ...f.options.parent, workspaceId: null }, plan: { ...plan, featureValues: { auto_accept: false, permissionMode: "bypassPermissions", fast_mode: true } } });
  assert.deepEqual(f.created[0].config.featureValues, { auto_accept: false, fast_mode: true }); assert.equal(f.created[0].config.modeId, "auto");
});

test("Paseo runner uses an archived parent's existing workspace and errors when it cannot", async () => {
  const f = runFixture(); await runPaseoStructured({ ...f.options, parent: { ...f.options.parent, archived: true }, title: "观测台建议 · 近 7 天" });
  assert.equal(f.created.length, 0); assert.equal(f.workspaceCreated.length, 1); assert.equal((f.workspaceCreated[0] as { id: string }).id, "workspace"); assert.equal(f.archived(), 1);
  assert.deepEqual((f.workspaceCreated[0] as { options: PaseoAgentCreateOptions }).options.labels, { "observatory.role": "insight", "observatory.job": "job-1", "subagent-notifications": "off" });
  await assert.rejects(runPaseoStructured({ ...f.options, parent: { ...f.options.parent, archived: true, workspaceId: null } }), /无法在该会话的工作区启动分析/);
});

test("Paseo runner denies all pending permissions and continues to the final report", async () => {
  const f = runFixture([result("permission", { final: snapshot({ pendingPermissions: [{ id: "p1" }, { id: "p2" }] }) }), result()]);
  await runPaseoStructured(f.options); assert.deepEqual(f.denied, ["p1", "p2"].map(requestId => ({ requestId, response: { behavior: "deny", message: INSIGHT_PERMISSION_MESSAGE } }))); assert.equal(f.waits.length, 2); assert.equal(f.archived(), 1);
});

test("Paseo runner refreshes missing permission snapshots and denies the discovered request", async () => {
  const f = runFixture([result("permission", { final: null }), result()]); let refreshed = 0;
  f.handle.refresh = async () => { refreshed++; return { agent: snapshot({ pendingPermissions: [{ id: "refreshed" }] }), project: null }; };
  await runPaseoStructured(f.options); assert.equal(refreshed, 1); assert.deepEqual(f.denied, [{ requestId: "refreshed", response: { behavior: "deny", message: INSIGHT_PERMISSION_MESSAGE } }]);
});

test("Paseo runner caps repeated permission requests and archives the helper", async () => {
  const f = runFixture(Array.from({ length: 9 }, (_, i) => result("permission", { final: snapshot({ pendingPermissions: [{ id: `p${i}` }] }) })));
  await assert.rejects(runPaseoStructured(f.options), /超过 8 次/); assert.equal(f.denied.length, 9); assert.equal(f.archived(), 1);
});

test("Paseo runner retries invalid JSON on the same handle and accepts fenced or surrounded JSON", async () => {
  for (const text of ['```json\n{"summary":"fenced"}\n```', '说明：{"summary":"surrounded"} 结束']) {
    const f = runFixture([result("idle", { lastMessage: "not JSON" }), result("idle", { lastMessage: text })]);
    let retries = 0; const output = await runPaseoStructured({ ...f.options, parent: { ...f.options.parent, workspaceId: null }, onRetry: () => { retries++; } });
    assert.ok(output.value.summary); assert.equal(f.created.length, 1); assert.equal(f.retry.length, 1); assert.match(f.retry[0], /只输出符合 schema 的 JSON/); assert.equal(retries, 1); assert.equal(f.archived(), 1);
  }
});

test("Paseo runner permits only one schema retry", async () => {
  const f = runFixture([result("idle", { lastMessage: "{}" }), result("idle", { lastMessage: "{}" })]);
  await assert.rejects(runPaseoStructured(f.options)); assert.equal(f.retry.length, 1); assert.equal(f.archived(), 1);
});

test("Paseo runner archives on provider error and provider timeout", async () => {
  for (const status of ["error", "timeout"] as const) { const f = runFixture([result(status, { error: "provider failed" })]); await assert.rejects(runPaseoStructured(f.options), status === "error" ? /Paseo 分析失败/ : /Paseo 分析超时/); assert.equal(f.retry.length, 0); assert.equal(f.archived(), 1); }
});

// What Paseo says when a provider did not negotiate prompt.output_schema, such as every ACP-adapter provider (#27).
const REFUSED = "Provider does not support prompt.output_schema";
const refused = () => result("error", { error: REFUSED, final: snapshot({ lastError: REFUSED }), lastMessage: null });
const createdIn = (f: ReturnType<typeof runFixture>, index: number) => (f.workspaceCreated[index] as { options: PaseoAgentCreateOptions }).options;

test("only Paseo's refusal of prompt.output_schema counts as a provider without structured output", () => {
  assert.equal(refusesOutputSchema(new Error(REFUSED)), true); assert.equal(refusesOutputSchema(REFUSED), true);
  assert.equal(refusesOutputSchema(new Error("Provider does not support prompt.image")), false); assert.equal(refusesOutputSchema("provider failed"), false);
  assert.equal(refusesOutputSchema(null), false); assert.equal(refusesOutputSchema(undefined), false);
  const prompt = plainJsonPrompt("证据", outputSchema);
  assert.ok(prompt.startsWith("证据\n\n")); assert.ok(prompt.endsWith(JSON.stringify(draft7Schema))); assert.match(prompt, /只回复一个 JSON 对象/);
});

test("OpenCode v2 gets the same Draft 7 schema in the prompt and structured output", async () => {
  const f = runFixture();
  await runPaseoStructured({ ...f.options, plan: { ...plan, info: { ...plan.info, provider: "opencode" } } });
  const request = createdIn(f, 0);
  assert.equal(request.outputSchema?.$schema, "http://json-schema.org/draft-07/schema#");
  assert.ok(request.prompt?.endsWith(JSON.stringify(request.outputSchema)));
});

/** JSON Schema Draft 7's keywords, without `$id`: Ajv throws on a second schema with an id it has compiled before. */
const DRAFT7_KEYWORDS = new Set(["$schema", "$ref", "$comment", "title", "description", "default", "readOnly", "examples", "type", "enum", "const",
  "multipleOf", "maximum", "exclusiveMaximum", "minimum", "exclusiveMinimum", "maxLength", "minLength", "pattern", "format", "contentMediaType", "contentEncoding",
  "items", "additionalItems", "maxItems", "minItems", "uniqueItems", "contains", "maxProperties", "minProperties", "required", "properties", "patternProperties",
  "additionalProperties", "dependencies", "propertyNames", "definitions", "if", "then", "else", "allOf", "anyOf", "oneOf", "not"]);
/** Keywords whose keys are names the schema's author chose, and keywords that hold plain values. */
const NAMED = new Set(["properties", "patternProperties", "definitions", "dependencies"]), VALUES = new Set(["enum", "const", "default", "examples"]);
function notDraft7(node: unknown): string[] {
  if (!node || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap(notDraft7);
  return Object.entries(node).flatMap(([key, value]) => [...(DRAFT7_KEYWORDS.has(key) ? [] : [key]), ...(VALUES.has(key) ? [] : notDraft7(NAMED.has(key) ? Object.values(value as object) : value))]);
}

test("every schema a helper gets is plain Draft 7, the only draft Paseo's OpenCode v2 client can compile (#77)", async () => {
  // That client compiles the schema with Ajv's default export, which throws on another draft's address and skips keywords it does not know.
  const tuple = z.toJSONSchema(z.object({ prefixItems: z.array(z.tuple([z.string()])) }));
  assert.deepEqual(notDraft7(tuple), ["prefixItems"], "the check looks inside lists and does not take a field's name for a keyword");
  const schemas = { report: insightReportSchema, "report with web claims": insightClaimsReportSchema, suggestions: suggestionReportSchema, recap: recapOutputSchema };
  for (const [name, schema] of Object.entries(schemas)) {
    const f = runFixture(); await runPaseoStructured({ ...f.options, schema });
    const sent = createdIn(f, 0).outputSchema;
    assert.equal(sent?.$schema, "http://json-schema.org/draft-07/schema#", name); assert.equal(sent?.type, "object", name); assert.deepEqual(notDraft7(sent), [], name);
  }
});

test("every request carries the JSON Schema in words, as Claude Code, Pi and extends: acp clients take the output schema and drop it (#39)", async () => {
  // No snapshot says which providers enforce it, so the schema still goes along for those that do (Codex, OpenCode).
  for (const provider of ["claude", "codex", "custom"]) {
    const f = runFixture(); await runPaseoStructured({ ...f.options, plan: { ...plan, info: { ...plan.info, provider } } });
    assert.equal(createdIn(f, 0).prompt, plainJsonPrompt("证据", outputSchema), provider); assert.deepEqual(createdIn(f, 0).outputSchema, draft7Schema, provider);
    assert.equal(f.retry.length, 0);
  }
});

test("a provider that refuses the output schema is asked for plain JSON on the same helper, then remembered per connection (#27)", async () => {
  const f = runFixture([refused(), result("idle", { lastMessage: '{"summary":"纯文本 JSON"}' })]);
  let retries = 0; const sessions: string[] = [];
  const output = await runPaseoStructured({ ...f.options, onRetry: () => { retries++; }, onSession: info => { sessions.push(info.sessionAgentId!); } });
  assert.equal(output.value.summary, "纯文本 JSON"); assert.equal(output.runner.sessionAgentId, "helper"); assert.deepEqual(sessions, ["helper"]);
  // The first request carried the schema; the same helper then got the same request again (the schema in words), not a validation retry.
  assert.equal(f.workspaceCreated.length, 1); assert.deepEqual(createdIn(f, 0).outputSchema, draft7Schema); assert.equal(createdIn(f, 0).prompt, plainJsonPrompt("证据", outputSchema));
  assert.deepEqual(f.retry, [plainJsonPrompt("证据", outputSchema)]); assert.equal(retries, 0); assert.equal(f.archived(), 1);
  // The next helper for this provider on this connection starts with the plain request and no schema.
  assert.equal((await runPaseoStructured({ ...f.options, jobId: "job-2" })).value.summary, "有效观察");
  assert.equal("outputSchema" in createdIn(f, 1), false); assert.equal(createdIn(f, 1).prompt, plainJsonPrompt("证据", outputSchema)); assert.equal(f.retry.length, 1);
  // Other providers, and the same provider on another connection, still get the schema.
  await runPaseoStructured({ ...f.options, plan: { ...plan, info: { ...plan.info, provider: "codex" } } }); assert.deepEqual(createdIn(f, 2).outputSchema, draft7Schema);
  const other = runFixture(); await runPaseoStructured(other.options); assert.deepEqual(createdIn(other, 0).outputSchema, draft7Schema); assert.equal(createdIn(other, 0).prompt, plainJsonPrompt("证据", outputSchema));
});

test("on Paseo 0.11, whose create request itself refuses the schema, a new helper is asked for plain JSON (#27)", async () => {
  for (const archived of [false, true]) {
    const f = runFixture(), requests: PaseoAgentCreateOptions[] = [];
    const create = async (options: PaseoAgentCreateOptions) => { requests.push(options); if (options.outputSchema) throw new Error(REFUSED); return f.handle; };
    f.paseo.agents.create = create; f.paseo.workspaces.ref = (() => ({ agents: { create } })) as unknown as PaseoApi["workspaces"]["ref"];
    // An archived parent's workspace path passes the refusal on rather than reporting that the workspace is unusable.
    const output = await runPaseoStructured({ ...f.options, parent: { ...f.options.parent, archived, workspaceId: archived ? "workspace" : null } });
    assert.equal(output.value.summary, "有效观察"); assert.equal(requests.length, 2); assert.ok(requests[0].outputSchema); assert.equal(requests[0].prompt, plainJsonPrompt("证据", outputSchema));
    assert.equal("outputSchema" in requests[1], false); assert.equal(requests[1].prompt, plainJsonPrompt("证据", outputSchema)); assert.equal(f.retry.length, 0); assert.equal(f.archived(), 1);
  }
});

test("a plain JSON reply that fails validation again after the retry names the missing structured output (#27)", async () => {
  const f = runFixture([refused(), result("idle", { lastMessage: "{}" }), result("idle", { lastMessage: "不是 JSON" })]);
  await assert.rejects(runPaseoStructured(f.options), (error: Error) => error instanceof InsightReportError && /不支持结构化输出（prompt\.output_schema）/.test(error.message) && /校验说明：/.test(error.message));
  assert.equal(f.retry.length, 2); assert.equal(f.retry[0], plainJsonPrompt("证据", outputSchema)); assert.match(f.retry[1], /只输出符合 schema 的 JSON/); assert.equal(f.archived(), 1);
  // With a schema the provider enforced, the validation error is passed on as it is.
  const g = runFixture([result("idle", { lastMessage: "{}" }), result("idle", { lastMessage: "{}" })]);
  await assert.rejects(runPaseoStructured(g.options), (error: Error) => !/结构化输出/.test(error.message));
});

test("a refusal of the plain JSON request is a provider error, not another fallback (#27)", async () => {
  const f = runFixture([refused(), refused()]);
  await assert.rejects(runPaseoStructured(f.options), /Paseo 分析失败：Provider does not support prompt\.output_schema/); assert.equal(f.retry.length, 1); assert.equal(f.archived(), 1);
});

test("Paseo runner aborts a pending wait immediately and archives", async () => {
  const f = runFixture(), waiting = deferred<void>(), never = deferred<PaseoAgentRunResult>(), controller = new AbortController();
  f.handle.waitForFinish = async () => { waiting.resolve(); return never.promise; };
  const run = runPaseoStructured({ ...f.options, signal: controller.signal }); await waiting.promise; controller.abort();
  await assert.rejects(run, /分析已取消/); assert.equal(f.archived(), 1); never.resolve(result());
});

test("Paseo runner archives a helper whose creation resolves after cancellation", async () => {
  const f = runFixture(), creating = deferred<PaseoAgentHandle>(), controller = new AbortController(), archived = deferred<void>();
  f.paseo.agents.create = async () => creating.promise;
  const original = f.handle.archive; f.handle.archive = async () => { const output = await original(); archived.resolve(); return output; };
  const run = runPaseoStructured({ ...f.options, parent: { ...f.options.parent, workspaceId: null }, signal: controller.signal }); controller.abort(); await assert.rejects(run, /分析已取消/);
  creating.resolve(f.handle); await archived.promise; assert.equal(f.archived(), 1);
});

test("Paseo runner total deadline aborts a stalled wait using injected timers", async () => {
  const f = runFixture(), waiting = deferred<void>(), never = deferred<PaseoAgentRunResult>(); let timeout: (() => void) | undefined;
  f.handle.waitForFinish = async () => { waiting.resolve(); return never.promise; };
  const run = runPaseoStructured({ ...f.options, timers: { set(callback) { timeout = callback; return 1; }, clear() {} } });
  await waiting.promise; timeout!(); await assert.rejects(run, /Paseo 分析超时/); assert.equal(f.archived(), 1); never.resolve(result());
});

test("Paseo runner bounds a stalled archive and reports the cleanup failure", async () => {
  const f = runFixture(), archiveStarted = deferred<void>(), never = deferred<{ archivedAt: string }>(), timerReady = deferred<void>();
  let fireCleanup: (() => void) | undefined; const warnings: string[] = [];
  f.handle.archive = async () => { archiveStarted.resolve(); return never.promise; };
  const run = runPaseoStructured({ ...f.options, onCleanupError: error => { warnings.push(error.message); }, timers: { set(callback, delay) { if (delay === 5000) { fireCleanup = callback; timerReady.resolve(); } return callback; }, clear() {} } });
  await archiveStarted.promise; await timerReady.promise; fireCleanup!(); assert.equal((await run).value.summary, "有效观察"); assert.match(warnings[0], /归档失败.*超时/); never.resolve({ archivedAt: "2026-09-23" });
});

test("startup cleanup archives only unowned live insight agents after reading all pages", async () => {
  const calls: string[] = [], archived: string[] = [];
  const agent = (id: string, job: string, extra: Record<string, unknown> = {}) => ({ agent: { id, labels: { "observatory.role": "insight", "observatory.job": job }, ...extra } });
  const paseo = { agents: { list: async (options: { page: { cursor?: string }; filter: unknown }) => { calls.push(options.page.cursor ?? "first"); assert.deepEqual(options.filter, { includeArchived: false, labels: { "observatory.role": "insight" } });
    return options.page.cursor ? { entries: [agent("stale-2", "old"), agent("archived", "old", { archivedAt: "yesterday" }), agent("ordinary", "old", { labels: {} })], pageInfo: { hasMore: false, nextCursor: null } }
      : { entries: [agent("stale-1", "old"), agent("owned", "active")], pageInfo: { hasMore: true, nextCursor: "next" } }; }, ref: (id: string) => ({ archive: async () => { assert.deepEqual(calls, ["first", "next"]); archived.push(id); } }) } } as unknown as PaseoApi;
  assert.deepEqual(await cleanupInsightAgents(paseo, new Set(["active"])), { archived: 2, errors: [] }); assert.deepEqual(archived, ["stale-1", "stale-2"]);
  assert.equal(isInsightAgent({ labels: { "observatory.role": "insight" } }), true); assert.equal(isInsightAgent({ labels: {} }), false);
});

test("startup cleanup reports archive failures and tolerates a minimal fake API", async () => {
  assert.deepEqual(await cleanupInsightAgents({} as PaseoApi), { archived: 0, errors: [] });
  const paseo = { agents: { list: async () => ({ entries: [{ agent: snapshot({ labels: { "observatory.role": "insight", "observatory.job": "old" } }) }], pageInfo: { hasMore: false, nextCursor: null } }), ref: () => ({ archive: async () => { throw new Error("offline"); } }) } } as unknown as PaseoApi;
  const cleanup = await cleanupInsightAgents(paseo); assert.equal(cleanup.archived, 0); assert.match(cleanup.errors[0], /helper.*归档失败.*offline/);
});

test("startup cleanup bounds a stalled listing using injected timers", async () => {
  const never = deferred<never>(); let expire: (() => void) | undefined;
  const paseo = { agents: { list: async () => never.promise } } as unknown as PaseoApi;
  const cleanup = cleanupInsightAgents(paseo, new Set(), { now: () => 0, timers: { set(callback) { expire = callback; return 1; }, clear() {} } });
  expire!(); await assert.rejects(cleanup, /超时/);
});
