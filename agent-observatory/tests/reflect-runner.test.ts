import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InsightRunnerRegistry, runPaseoStructured } from "../server/insight-runner";
import { InsightManager } from "../server/insights";
import { reviewReflection } from "../server/reflect-review";
import { collectSuggestionContext } from "../server/insight-suggestions";
import type { PaseoApi, PaseoAgentCreateOptions } from "../server/paseo-types";
import { defaultReflectReviewer, insightReportSchema, startInsight, type InsightJob } from "../shared/insights";
import { deferred } from "./insight-wait";

const pin = { provider: "codex-proxy", model: "m", account: "LabA", workspaceId: "blank", verifiedToolFree: true };
const { verifiedToolFree: _attested, ...route } = pin;
const chosen = { ...route, thinkingOptionId: "medium" };
const main = { provider: pin.provider, model: pin.model };
const enabled = { provider: pin.provider, modes: [{ id: "auto" }], enabled: true, status: "ready",
  models: [{ id: "m", thinkingOptions: [{ id: "high" }, { id: "medium" }] }] };
function fixture() {
  const config = { tools: { enabled: false }, providers: { "codex-proxy": { extends: "codex" } } };
  const entries: object[] = [enabled];
  const api = { config: { get: async () => ({ config }) }, providers: { snapshot: async () => ({ entries }) } } as unknown as PaseoApi;
  return { config, entries, registry: new InsightRunnerRegistry(api, { findBinary: async () => { throw Error("no auto fallback"); } }) };
}
async function policy() {
  const dir = await mkdtemp(join(tmpdir(), "observatory-reflect-"));
  return { dir, set: (entries: unknown) => writeFile(join(dir, "reflect-reviewers.json"), JSON.stringify(entries)),
    close: () => rm(dir, { recursive: true, force: true }) };
}

test("a manual choice must match a fresh, host-verified route including account and actual effort", async () => {
  const { registry, config, entries } = fixture(), f = await policy();
  try {
    assert.deepEqual(await registry.reflectReviewers(f.dir), []);
    await f.set([pin]);
    const choices = await registry.reflectReviewers(f.dir);
    assert.deepEqual(choices, [chosen]);
    assert.deepEqual(defaultReflectReviewer(main, choices), chosen);
    assert.equal(defaultReflectReviewer({ ...main, model: "unknown" }, choices), null);
    assert.equal(defaultReflectReviewer({ ...main, provider: "other" }, choices), null);
    const plan = await registry.resolveReflection(f.dir, chosen);
    entries[0] = { ...enabled, models: [...enabled.models, { ...enabled.models[0], id: "small" }] };
    await f.set([pin, { ...pin, model: "small" }]);
    assert.deepEqual((await registry.reflectReviewers(f.dir)).map(choice => choice.model), ["m", "small"]);
    entries[0] = enabled;
    await f.set([pin]);
    assert.equal(plan.info.modeId, "auto");
    assert.equal(plan.providerOptions?.approval_policy, "never");
    assert.equal(plan.providerOptions?.sandbox_mode, "read-only");
    await assert.rejects(registry.resolveReflection(f.dir, { ...chosen, account: "other" }));
    config.tools.enabled = true;
    await assert.rejects(registry.resolveReflection(f.dir, chosen));
    config.tools.enabled = false;
    entries[0] = { ...enabled, models: [{ id: "m", thinkingOptions: [{ id: "low" }] }] };
    assert.equal((await registry.reflectReviewers(f.dir))[0].thinkingOptionId, "low");
    await assert.rejects(registry.resolveReflection(f.dir, chosen));
    for (const change of [{ enabled: false }, { status: "loading" }, { models: [] }, { models: [{ id: "m" }] }, { modes: [{ id: "plan" }] },
      { modes: [{ id: "auto", isUnattended: true }] }, { models: [{ id: "m", thinkingOptions: [{ id: "max" }] }] }]) {
      entries[0] = { ...enabled, ...change };
      assert.deepEqual(await registry.reflectReviewers(f.dir), []);
    }
    entries[0] = enabled;
    for (const bad of [[route], [pin, { ...pin, account: "other" }], [{ ...pin, account: "" }], [{ ...pin, verifiedToolFree: false }]]) {
      await f.set(bad);
      assert.deepEqual(await registry.reflectReviewers(f.dir), []);
    }
    entries[0] = { ...enabled, provider: "unknown", modes: [{ id: "plan" }] };
    await f.set([{ ...pin, provider: "unknown" }]);
    assert.deepEqual(await registry.reflectReviewers(f.dir), []);
  } finally { await f.close(); }
});

test("the manual RPC needs explicit confirmation and cannot mix Reflect with an ordinary runner", () => {
  const payload = { mode: "reflect", agentId: "a", reviewer: { ...chosen, source: main, confirmed: true } };
  assert.equal(startInsight.input.safeParse(payload).success, true);
  for (const bad of [{ reviewer: undefined }, { reviewer: { ...chosen, source: main } }, { mode: "full" }, { runner: { kind: "auto" } }])
    assert.equal(startInsight.input.safeParse({ ...payload, ...bad }).success, false);
});

test("a single independent blank session is verified before the data leaves, and archived even on failure", async () => {
  const f = await policy();
  try {
    await f.set([pin]);
    const plan = await fixture().registry.resolveReflection(f.dir, chosen);
    for (const scenario of ["normal", "wrong-model", "wrong-mode", "wrong-workspace", "wrong-access", "main-returned", "parse-error", "timeout"]) {
      const requests: Omit<PaseoAgentCreateOptions, "cwd">[] = [], calls: string[] = [];
      const api = { workspaces: { ref: (workspaceId: string) => ({ agents: { create: async (create: PaseoAgentCreateOptions) => {
        requests.push(create);
        return { current: () => null, id: scenario === "main-returned" ? "a" : "r", refresh: async () => ({ agent: { ...main, id: "r", status: "idle", labels: create.labels,
          model: scenario === "wrong-model" ? "unknown" : main.model, currentModeId: scenario === "wrong-mode" ? "danger" : "auto",
          workspaceId: scenario === "wrong-workspace" ? "w" : workspaceId, thinkingOptionId: "medium",
          options: scenario === "wrong-access" ? {} : create.config.options } }),
          run: async (prompt: string) => { calls.push("run"); assert.match(prompt, /synthetic/);
            return { status: scenario === "timeout" ? "timeout" : "idle", lastMessage: "reply" }; },
          archive: async () => { calls.push("archive"); } };
      } } }) } } as unknown as PaseoApi;
      const promise = runPaseoStructured({ paseo: api, plan, jobId: "job", parent: { id: "a", title: "secret", cwd: "/main", workspaceId: "w", archived: false },
        prompt: "synthetic", schema: insightReportSchema, systemPrompt: "observer", signal: new AbortController().signal,
        parse: answer => { if (scenario === "parse-error") throw new Error("invalid"); return answer; } });
      if (scenario === "normal") assert.equal((await promise).value, "reply"); else await assert.rejects(promise);
      assert.equal(requests.length, 1);
      const request = requests[0];
      assert.ok(!request.parent && !request.prompt && !request.labels?.["paseo.parent-agent-id"]);
      assert.doesNotMatch(JSON.stringify(request), /secret|synthetic/);
      assert.deepEqual(request.config.toolPolicy, { preapproved: [], unmatched: "deny" });
      assert.deepEqual(request.config.mcpServers, {});
      assert.deepEqual(calls, scenario === "main-returned" ? [] : scenario.startsWith("wrong") ? ["archive"] : ["run", "archive"], scenario);
    }
  } finally { await f.close(); }
});

async function reviewFixture(timeout = 10000, blocked = false) {
  const f = await policy(); await f.set([pin]);
  const answer = deferred<void>(), calls: string[] = [], requests: string[] = [];
  const hooks = { beforeDisclosure: async () => {} };
  const items: object[] = [{ type: "user_message", text: "Inspect only" }, { type: "tool_call", name: "Check", status: "running" }];
  const api = {
    config: { get: async () => ({ config: { tools: { enabled: false }, providers: { "codex-proxy": { extends: "codex" } } } }) },
    providers: { snapshot: async () => ({ entries: [enabled] }) },
    agents: { ref: (id: string) => ({
      refresh: async () => { calls.push("read " + id); return { agent: { ...main, id, status: "running", activeTurn: { turnId: "active" }, workspaceId: "project", waitingOn: 0, pendingPermissions: [] } }; },
      timeline: { refetch: async () => ({ epoch: "e", entries: items.map((item, i) => ({ seq: i + 1, turnId: "active", item })) }) },
    }) },
    workspaces: { ref: (workspaceId: string) => ({ current: () => ({ workspaceDirectory: "/blank" }), agents: { create: async (options: PaseoAgentCreateOptions) => {
      calls.push("create " + workspaceId);
      return { id: "review", current: () => null, refresh: async () => { await hooks.beforeDisclosure(); return { agent: { ...main, id: "review", labels: options.labels, status: "idle",
        currentModeId: "auto", thinkingOptionId: "medium", workspaceId, options: options.config.options } }; },
        run: async (prompt: string) => { requests.push(prompt); await answer.promise; return { status: "idle", lastMessage: JSON.stringify({
          summary: "check in progress", confidence: "medium", limitations: [],
          reflection: blocked ? { verdict: "BLOCKED", objective: "Inspect only", facts: "locked", evidence: ["a:e:2-2"], nextAction: "human", suggestedSteer: "If locked, ask the owner." }
            : { verdict: "HEALTHY", objective: "Inspect only", facts: "running", evidence: ["a:e:2-2"], nextAction: "continue", suggestedSteer: "" },
        }) }; }, archive: async () => { calls.push("archive reviewer"); } };
    } } }) },
  } as unknown as PaseoApi;
  const setup = { directory: f.dir, reflectTimeoutMs: timeout, findBinary: async () => "/irrelevant" };
  const manager = new InsightManager(setup);
  const start = (question: string, account = pin.account) => manager.start(api, "a", "manual", question, "reflect", undefined,
    { ...chosen, account, source: main, confirmed: true });
  const load = async (id: string): Promise<InsightJob> => { await manager.idle(); return (await manager.report(id)).job!; };
  return { ...f, manager, load, setup, api, answer, start, calls, requests, items, hooks };
}

test("manual jobs deduplicate by question and route, never influence automatic reviews or aggregate suggestions", async () => {
  const f = await reviewFixture();
  try {
    assert.deepEqual((await f.manager.reviewers(f.api, "a")).choices, [chosen]);
    const [one, same] = await Promise.all([f.start("Root cause?"), f.start(" Root cause? ")]);
    assert.equal(one.id, same.id);
    await assert.rejects(f.start("Is this a loop?"));
    await assert.rejects(f.start("Root cause?", "LabB"));
    await assert.rejects(f.manager.start(f.api, "a"));
    f.answer.resolve();
    const result = await f.load(one.id);
    assert.equal(result.status, "completed", result.error ?? undefined);
    assert.equal(result.source?.state?.activeTurnId, "active");
    assert.equal(result.report?.reflection?.verdict, "UNCERTAIN", "the only tool was still running without output");
    assert.equal(result.report?.reflection?.question, "Root cause?");
    assert.equal(result.report?.reflection?.instructions?.[0].text, "Inspect only");
    assert.equal(result.evidence?.[0].ref, "a:e:2-2");
    assert.equal(result.nextAutoAt, null);
    assert.equal(result.freshness?.state, "unknown");
    assert.equal(f.requests.length, 1);
    assert.match(f.requests[0], /Root cause/);
    assert.deepEqual(f.calls.filter(call => !call.startsWith("read ")), ["create blank", "archive reviewer"]);
    assert.doesNotMatch(JSON.stringify(collectSuggestionContext([result], 7, Date.now())), /check in progress|Inspect only/);
    const other = await f.load((await f.start("Is this a loop?")).id);
    assert.equal(other.status, "completed");
    assert.notEqual(other.id, one.id);
    assert.match(f.requests[1], /Is this a loop/);
    assert.doesNotMatch(f.requests[1], /Root cause/);
    await f.manager.close();
    const reopened = new InsightManager(f.setup);
    try {
      const restored = (await reopened.report(one.id)).job;
      assert.deepEqual(restored?.report?.reflection, result.report?.reflection);
      assert.equal(restored?.nextAutoAt, null);
    }
    finally { await reopened.close(); }
  } finally { f.answer.resolve(); await f.manager.close(); await f.close(); }
});

test("missing evidence and expired reviewer consent spend nothing", async () => {
  const f = await reviewFixture(); f.answer.resolve();
  try {
    const bad = await f.load((await f.start("Why?", "different")).id);
    assert.equal(bad.status, "failed");
    f.items.pop();
    const empty = await f.load((await f.start("Why?")).id);
    assert.equal(empty.status, "skipped");
    assert.match(empty.stage, /UNCERTAIN/);
    assert.equal(empty.source?.state?.activeTurnId, "active");
    assert.equal(empty.source?.endSeq, 1);
    assert.equal(f.requests.length, 0);
  } finally { await f.manager.close(); await f.close(); }
});

test("reflection timeout fails the job, closes only its helper and does not retry", async () => {
  const f = await reviewFixture(120);
  try {
    const job = await f.load((await f.start("Why?")).id);
    assert.equal(job.status, "failed");
    assert.ok(job.error);
    assert.deepEqual(f.calls.filter(call => !call.startsWith("read ")), ["create blank", "archive reviewer"]);
    assert.equal(f.requests.length, 1);
  } finally { f.answer.resolve(); await f.manager.close(); await f.close(); }
});

test("revocation while gathering evidence blocks disclosure", async () => {
  const f = await reviewFixture(); f.answer.resolve();
  try {
    const source = f.api.agents.ref("a");
    const fetch = source.timeline.refetch.bind(source.timeline);
    source.timeline.refetch = async options => { await f.set([]); return fetch(options); };
    f.api.agents.ref = () => source;
    const revoked = await f.load((await f.start("Was this expected?")).id);
    assert.equal(revoked.status, "failed");
    assert.equal(f.requests.length, 0);
    assert.ok(!f.calls.includes("create blank"));
  } finally { await f.manager.close(); await f.close(); }
});

test("DSH requires an attested account route with tools disabled, never the ordinary plan shortcut", async () => {
  const f = await policy(), { registry, entries, config } = fixture();
  try {
    const provider = "deepseek-harness-native", model = "deepseek-account/deepseek-flash";
    const dsh = { ...pin, provider, model };
    await f.set([dsh]);
    const meta = { ...enabled, provider, models: [{ id: model, thinkingOptions: [{ id: "off" }, { id: "high" }] }] };
    entries[0] = { ...meta, modes: [{ id: "plan", colorTier: "planning" }] };
    assert.deepEqual(await registry.reflectReviewers(f.dir), []);
    entries[0] = { ...meta, modes: [{ id: "build", colorTier: "moderate" }] };
    const choices = await registry.reflectReviewers(f.dir);
    assert.equal(choices[0].thinkingOptionId, "off");
    assert.equal((await registry.resolveReflection(f.dir, choices[0])).info.modeId, "build");
    config.tools.enabled = true;
    assert.deepEqual(await registry.reflectReviewers(f.dir), []);
    config.tools.enabled = false;
    await f.set([{ ...dsh, verifiedToolFree: false }]);
    assert.deepEqual(await registry.reflectReviewers(f.dir), []);
  } finally { await f.close(); }
});

test("a route revoked while the empty helper starts is checked again before disclosing the task", async () => {
  const f = await reviewFixture(); f.answer.resolve();
  try {
    f.hooks.beforeDisclosure = async () => { await f.set([]); };
    const revoked = await f.load((await f.start("Check the wait")).id);
    assert.equal(revoked.status, "failed");
    assert.deepEqual(f.calls.filter(call => !call.startsWith("read ")), ["create blank", "archive reviewer"]);
    assert.equal(f.requests.length, 0);
  } finally { await f.manager.close(); await f.close(); }
});

test("a persisted Reflect citation survives excerpt budgets but detects a change hidden by both excerpts", async () => {
  const f = await reviewFixture(10000, true);
  const detail = { type: "shell", command: "check", cwd: "/private/qa", exitCode: 73,
    output: "locked\n" + "a".repeat(3400) + "internal-note" + "b".repeat(3400) };
  f.items[1] = { type: "tool_call", name: "Check", status: "failed", detail };
  f.answer.resolve();
  try {
    const job = await f.load((await f.start("What is missing?")).id);
    assert.equal(job.report?.reflection?.verdict, "BLOCKED", job.error ?? undefined);
    await f.manager.close();
    const reopened = new InsightManager(f.setup);
    try {
      const saved = (await reopened.report(job.id)).job!;
      assert.equal(saved.evidence?.[0].text.length, 2000);
      assert.doesNotMatch(JSON.stringify(saved), /internal-note|\/private\/qa/);
      assert.doesNotMatch(f.requests[0], /internal-note|\/private\/qa|summaryHash/);
      const check = () => reviewReflection(f.api, saved);
      assert.equal((await check()).status, "current");
      detail.output = detail.output.replace("\n", "\r\n");
      assert.equal((await check()).status, "current");
      detail.output = detail.output.replace("internal-note", "other-message");
      const changed = await check();
      assert.ok(changed.status === "uncertain" && changed.reason === "missing");
      assert.equal(changed.suggestion, null);
    } finally { await reopened.close(); }
  } finally { await f.manager.close(); await f.close(); }
});
