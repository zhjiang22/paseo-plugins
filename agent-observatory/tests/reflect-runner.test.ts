import assert from "node:assert/strict";
import test from "node:test";
import { chmod, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InsightRunnerRegistry, readReflectPins, runPaseoStructured } from "../server/insight-runner";
import { InsightManager, registerInsights } from "../server/insights";
import { MAX_REFLECTIONS, MAX_SUCCESSFUL_REPORTS, retainInsightJobs } from "../server/insight-storage";
import { reviewReflection } from "../server/reflect-review";
import { collectSuggestionContext } from "../server/insight-suggestions";
import type { PaseoApi, PaseoAgentCreateOptions } from "../server/paseo-types";
import { defaultReflectReviewer, insightJobSchema, insightReportSchema, listInsightJobs, listReflectReviewers, startInsight, type InsightJob } from "../shared/insights";
import { pluginHost } from "./caller-host";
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
    assert.deepEqual(await registry.reflectReviewers(f.dir), { choices: [], problem: "missing" });
    await f.set([pin]);
    const { choices, problem } = await registry.reflectReviewers(f.dir);
    assert.equal(problem, null);
    assert.deepEqual(choices, [chosen]);
    assert.deepEqual(defaultReflectReviewer(main, choices), chosen);
    assert.equal(defaultReflectReviewer({ ...main, model: "unknown" }, choices), null);
    assert.equal(defaultReflectReviewer({ ...main, provider: "other" }, choices), null);
    const plan = await registry.resolveReflection(f.dir, chosen);
    entries[0] = { ...enabled, models: [...enabled.models, { ...enabled.models[0], id: "small" }] };
    await f.set([pin, { ...pin, model: "small" }]);
    assert.deepEqual((await registry.reflectReviewers(f.dir)).choices.map(choice => choice.model), ["m", "small"]);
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
    assert.equal((await registry.reflectReviewers(f.dir)).choices[0].thinkingOptionId, "low");
    await assert.rejects(registry.resolveReflection(f.dir, chosen));
    for (const change of [{ enabled: false }, { status: "loading" }, { models: [] }, { models: [{ id: "m" }] }, { modes: [{ id: "plan" }] },
      { modes: [{ id: "auto", isUnattended: true }] }, { models: [{ id: "m", thinkingOptions: [{ id: "max" }] }] }]) {
      entries[0] = { ...enabled, ...change };
      assert.deepEqual(await registry.reflectReviewers(f.dir), { choices: [], problem: "ineligible" });
    }
    entries[0] = { ...enabled, provider: "unknown", modes: [{ id: "plan" }] };
    await f.set([{ ...pin, provider: "unknown" }]);
    assert.deepEqual(await registry.reflectReviewers(f.dir), { choices: [], problem: "ineligible" });
  } finally { await f.close(); }
});

test("a refused reviewer file says why, without its contents, and never asks the daemon", async () => {
  const f = await policy(), file = join(f.dir, "reflect-reviewers.json"), registry = new InsightRunnerRegistry({} as PaseoApi);
  const expect = async (problem: string) => {
    assert.deepEqual(await readReflectPins(f.dir), { pins: [], problem });
    assert.deepEqual(await registry.reflectReviewers(f.dir), { choices: [], problem });
  };
  try {
    await expect("missing");
    for (const [content, problem] of [["[]", "missing"], ["[{", "json"], ["", "json"], ["{}", "entries"], [" ".repeat(16385), "size"]]) {
      await writeFile(file, content); await expect(problem);
    }
    for (const [entries, problem] of [[[route], "entries"], [[{ ...pin, account: "" }], "entries"], [[{ ...pin, verifiedToolFree: false }], "entries"], [[{ ...pin, note: "x" }], "entries"],
      [Array.from({ length: 17 }, (_, i) => ({ ...pin, model: `m${i}` })), "entries"], [[pin, pin], "duplicate"], [[pin, { ...pin, model: "small", account: "other" }], "accounts"]] as const) {
      await f.set(entries); await expect(problem);
    }
    await f.set([pin]);
    assert.equal((await readReflectPins(f.dir)).problem, null);
    for (const mode of [0o620, 0o602, 0o666]) { await chmod(file, mode); await expect("permissions"); }
    // Node on Windows reports 0666 for every file that can be written at all: who else may write is in the ACL, which it does not show.
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try { assert.deepEqual(await readReflectPins(f.dir), { pins: [pin], problem: null }); } finally { Object.defineProperty(process, "platform", platform); }
    await chmod(file, 0o600);
    const real = join(f.dir, "real.json"); await writeFile(real, JSON.stringify([pin]), { mode: 0o600 });
    await unlink(file); await symlink(real, file); await expect("unreadable");
    await unlink(file); await mkdir(file); await expect("unreadable");
  } finally { await f.close(); }
});

test("a reflection waits for the catalog read under way and reads again itself, one read at a time, and its failure drops nothing", async () => {
  const f = await policy(); await f.set([pin]);
  // Each read is held open by hand, and told of as it starts: nothing here counts time or turns of the event loop.
  const reads = [0, 1, 2].map(() => ({ started: deferred<void>(), answer: deferred<Error | null>() }));
  let count = 0, open = 0, most = 0;
  const api = { config: { get: async () => {
    const read = reads[count++]; assert.ok(read, "a fourth read"); most = Math.max(most, ++open); read.started.resolve();
    const error = await read.answer.promise; open--;
    if (error) throw error;
    return { config: { tools: { enabled: false }, providers: { "codex-proxy": { extends: "codex" } } } };
  } }, providers: { snapshot: async () => ({ entries: [enabled] }) } } as unknown as PaseoApi;
  const registry = new InsightRunnerRegistry(api, { findBinary: async () => null });
  const ordinary = async () => (await registry.resolve({ kind: "provider", provider: pin.provider, model: "m", thinkingOptionId: null })).model;
  const fresh = () => (registry as unknown as { catalog(fresh: boolean): Promise<unknown> }).catalog(true);
  try {
    const first = ordinary(); await reads[0].started.promise;
    // Asked while a read is under way: what the daemon already told that one may be older than the question.
    const waiting = Promise.allSettled([fresh(), fresh()]);
    reads[0].answer.resolve(null); assert.equal(await first, "m");
    await reads[1].started.promise;
    // What was read stays good for everybody else, also while the fresh read is under way and after it failed.
    assert.equal(await ordinary(), "m");
    reads[1].answer.resolve(new Error("Daemon client closed"));
    for (const result of await waiting) { assert.ok(result.status === "rejected"); assert.match(String(result.reason), /Daemon client closed/); }
    assert.equal(await ordinary(), "m");
    assert.equal(count, 2, "one fresh read for both, and none for ordinary work");
    // A kept catalog is never enough for a reflection.
    const again = registry.reflectReviewers(f.dir); await reads[2].started.promise; reads[2].answer.resolve(null);
    assert.deepEqual((await again).choices, [chosen]);
    assert.deepEqual([count, most], [3, 1], "never two at once");
  } finally { for (const read of reads) read.answer.resolve(null); await f.close(); }
});

test("reflections have a small limit of their own and never push out an ordinary report or status", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 11, 30) + minute * 60_000).toISOString();
  const job = (id: string, minute: number, extra: object = {}) => insightJobSchema.parse({ id, agentId: `agent-${id}`, agentTitle: "A", projectName: "P", createdAt: at(minute), updatedAt: at(minute),
    status: "completed", trigger: "manual", stage: "", eligibility: null, coverage: null, model: "m", effort: null, usage: null, error: null,
    report: { summary: "s", health: "watch", confidence: "low", findings: [], strengths: ["x"], nextActions: [], limitations: [] }, ...extra });
  const ordinary = [...Array.from({ length: 80 }, (_, i) => job(`report-${i}`, i)), ...Array.from({ length: 80 }, (_, i) => job(`failed-${i}`, i, { status: "failed", report: null }))];
  const reflections = [...Array.from({ length: 40 }, (_, i) => job(`reflect-${i}`, 1000 + i, { reviewer: chosen })), ...Array.from({ length: 40 }, (_, i) => job(`refused-${i}`, 1000 + i, { reviewer: chosen, status: "failed", report: null }))];
  const active = Array.from({ length: 9 }, (_, i) => job(`active-${i}`, 2000 + i, { status: i % 2 ? "queued" : "analyzing", report: null, ...(i > 5 ? { reviewer: chosen } : {}) }));
  const alone = retainInsightJobs(ordinary).map(item => item.id), kept = retainInsightJobs([...reflections, ...ordinary, ...active]);
  assert.equal(alone.filter(id => id.startsWith("report-")).length, MAX_SUCCESSFUL_REPORTS);
  assert.deepEqual(kept.filter(item => !item.reviewer && !item.id.startsWith("active")).map(item => item.id), alone, "ordinary jobs are kept as if there were no reflections");
  assert.deepEqual(kept.filter(item => item.id.startsWith("reflect-")).map(item => item.id), Array.from({ length: MAX_REFLECTIONS }, (_, i) => `reflect-${39 - i}`));
  assert.equal(kept.filter(item => item.id.startsWith("active")).length, 9);
  assert.ok(kept.length <= 140, `${kept.length}: the list and the saved index hold 140`);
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
  const session: Record<string, unknown> = { status: "running", activeTurn: { turnId: "active" } }, cite = ["a:e:2-2"];
  const hooks = { beforeDisclosure: async () => {} };
  const items: object[] = [{ type: "user_message", text: "Inspect only" }, { type: "tool_call", name: "Check", status: "running" }];
  const api = {
    config: { get: async () => ({ config: { tools: { enabled: false }, providers: { "codex-proxy": { extends: "codex" } } } }) },
    providers: { snapshot: async () => ({ entries: [enabled] }) },
    agents: { ref: (id: string) => ({
      refresh: async () => { calls.push("read " + id); return { agent: { ...main, id, workspaceId: "project", waitingOn: 0, pendingPermissions: [], ...session } }; },
      timeline: { refetch: async () => ({ epoch: "e", entries: items.map((item, i) => ({ seq: i + 1, turnId: "active", item })) }) },
    }) },
    workspaces: { ref: (workspaceId: string) => ({ refresh: async () => ({ workspaceDirectory: "/blank" }), agents: { create: async (options: PaseoAgentCreateOptions) => {
      calls.push("create " + workspaceId);
      return { id: "review", current: () => null, refresh: async () => { await hooks.beforeDisclosure(); return { agent: { ...main, id: "review", labels: options.labels, status: "idle",
        currentModeId: "auto", thinkingOptionId: "medium", workspaceId, options: options.config.options } }; },
        run: async (prompt: string) => { requests.push(prompt); await answer.promise; return { status: "idle", lastMessage: JSON.stringify({
          summary: "check in progress", confidence: "medium", limitations: [],
          reflection: blocked ? { verdict: "BLOCKED", objective: "Inspect only", facts: "locked", evidence: cite, nextAction: "human", suggestedSteer: "If locked, ask the owner." }
            : { verdict: "HEALTHY", objective: "Inspect only", facts: "running", evidence: ["a:e:2-2"], nextAction: "continue", suggestedSteer: "" },
        }) }; }, archive: async () => { calls.push("archive reviewer"); } };
    } } }) },
  } as unknown as PaseoApi;
  const setup = { directory: f.dir, reflectTimeoutMs: timeout, findBinary: async () => "/irrelevant" };
  const manager = new InsightManager(setup);
  const start = (question: string, account = pin.account) => manager.start(api, "a", "manual", question, "reflect", undefined,
    { ...chosen, account, source: main, confirmed: true });
  const load = async (id: string): Promise<InsightJob> => { await manager.idle(); return (await manager.report(id)).job!; };
  return { ...f, manager, load, setup, api, answer, start, calls, requests, items, hooks, session, cite };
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

test("a session that is not running a turn is refused before anything is queued, collected or sent", async () => {
  const f = await reviewFixture(); f.answer.resolve();
  try {
    for (const state of [{ status: "idle", activeTurn: null }, { status: "closed", activeTurn: null }, { status: "running", activeTurn: null }, { status: "error", activeTurn: null }]) {
      Object.assign(f.session, state);
      await assert.rejects(f.start("Why?"), /只能在会话执行一轮任务时反思/, JSON.stringify(state));
    }
    assert.deepEqual((await f.manager.list("a")).jobs, []);
    assert.deepEqual([...new Set(f.calls)], ["read a"]);
    assert.equal(f.requests.length, 0);
  } finally { await f.manager.close(); await f.close(); }
});

test("a turn that ends while the reflection waits, or while its reviewer starts, spends no model request", async () => {
  const f = await reviewFixture(); f.answer.resolve();
  try {
    // Ends while the job collects its evidence.
    const source = f.api.agents.ref("a"), fetch = source.timeline.refetch.bind(source.timeline), ref = f.api.agents.ref;
    source.timeline.refetch = async options => { Object.assign(f.session, { status: "idle", activeTurn: null }); return fetch(options); };
    source.current = () => ({ ...main, id: "a", workspaceId: "project", waitingOn: 0, pendingPermissions: [], ...f.session }) as unknown as ReturnType<typeof source.current>;
    f.api.agents.ref = () => source;
    const waited = await f.load((await f.start("Why?")).id);
    assert.equal(waited.status, "skipped"); assert.match(waited.stage, /只能在会话执行一轮任务时反思/);
    assert.ok(!f.calls.includes("create blank"));
    // Ends, or gives way to another turn, while the empty reviewer session starts.
    f.api.agents.ref = ref;
    for (const state of [{ status: "idle", activeTurn: null }, { status: "running", activeTurn: { turnId: "next" } }]) {
      Object.assign(f.session, { status: "running", activeTurn: { turnId: "active" } }); f.calls.length = 0;
      f.hooks.beforeDisclosure = async () => { Object.assign(f.session, state); };
      const launched = await f.load((await f.start("Why?")).id);
      assert.equal(launched.status, "failed"); assert.match(launched.error!, /只能在会话执行一轮任务时反思/);
      assert.deepEqual(f.calls.filter(call => !call.startsWith("read ")), ["create blank", "archive reviewer"]);
    }
    assert.equal(f.requests.length, 0);
  } finally { await f.manager.close(); await f.close(); }
});

test("an automatic analysis that comes due during a reflection of the same session waits for it instead of being lost", async () => {
  const f = await reviewFixture();
  try {
    await f.manager.configure({ autoEnabled: true, runner: { kind: "provider", provider: pin.provider, model: "m", thinkingOptionId: null } });
    const reflection = await f.start("Why?");
    const auto = await f.manager.start(f.api, "a", "auto");
    assert.notEqual(auto.id, reflection.id); assert.equal(auto.status, "queued"); assert.equal(auto.trigger, "auto");
    assert.equal((await f.manager.start(f.api, "a", "auto")).id, auto.id, "one at a time, as without a reflection");
    f.answer.resolve();
    assert.equal((await f.load(reflection.id)).status, "completed");
    // Its own rules decide now, as on any other day: this short session is no case for an automatic report.
    const ended = await f.load(auto.id);
    assert.equal(ended.status, "skipped"); assert.equal(ended.reviewer, undefined); assert.equal(ended.eligibility?.eligible, false);
  } finally { f.answer.resolve(); await f.manager.close(); await f.close(); }
});

test("on Paseo 0.23 a reflection asks the caller's permission and the caller's client first; a list says only whether a reviewer is set up", async () => {
  const f = await reviewFixture(); f.answer.resolve(); await f.manager.close();
  const plugin = pluginHost(f.api), close = registerInsights(plugin.server, { directory: f.dir, findBinary: async () => null });
  const input = { agentId: "a", mode: "reflect" as const, reviewer: { ...chosen, source: main, confirmed: true as const } };
  const list = async () => listInsightJobs.output.parse(await plugin.call(listInsightJobs, { agentId: "a" }, f.api));
  try {
    assert.equal((await list()).reflectReady, true);
    for (const contract of [startInsight, listReflectReviewers]) for (const permissions of [["daemon.manage"], ["workspace.write"]])
      await assert.rejects(plugin.call(contract, input, f.api, { permissions }), /权限/, `${contract.name} ${permissions}`);
    await assert.rejects(plugin.call(startInsight, input, f.api, { hidden: ["a"] }), /outside session scope/);
    await assert.rejects(plugin.call(listReflectReviewers, { agentId: "a" }, f.api, { hidden: ["a"] }), /outside session scope/);
    assert.equal(f.requests.length, 0);
    const found = listReflectReviewers.output.parse(await plugin.call(listReflectReviewers, { agentId: "a" }, f.api));
    assert.deepEqual([found.choices, found.problem], [[chosen], null]);
    await f.set([{ ...pin, workspaceId: "project" }]);
    const own = listReflectReviewers.output.parse(await plugin.call(listReflectReviewers, { agentId: "a" }, f.api));
    assert.deepEqual([own.choices, own.problem], [[], "workspace"]);
    await writeFile(join(f.dir, "reflect-reviewers.json"), "[{");
    assert.equal((await list()).reflectReady, false);
    assert.equal(listReflectReviewers.output.parse(await plugin.call(listReflectReviewers, { agentId: "a" }, f.api)).problem, "json");
  } finally { await close(); await f.close(); }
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
    assert.deepEqual((await registry.reflectReviewers(f.dir)).choices, []);
    entries[0] = { ...meta, modes: [{ id: "build", colorTier: "moderate" }] };
    const { choices } = await registry.reflectReviewers(f.dir);
    assert.equal(choices[0].thinkingOptionId, "off");
    assert.equal((await registry.resolveReflection(f.dir, choices[0])).info.modeId, "build");
    config.tools.enabled = true;
    assert.deepEqual((await registry.reflectReviewers(f.dir)).choices, []);
    config.tools.enabled = false;
    await f.set([{ ...dsh, verifiedToolFree: false }]);
    assert.deepEqual((await registry.reflectReviewers(f.dir)).choices, []);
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

test("what was still running or being written when it was cited is saved as such, and stays the same evidence as it goes on", async () => {
  const f = await reviewFixture(10000, true); f.answer.resolve();
  const command = { type: "tool_call", name: "Check", callId: "check", detail: { type: "shell", command: "check", cwd: "/w" } };
  const written = (text: string) => ({ type: "assistant_message", text });
  const run = async (items: object[], cite: string[]) => {
    f.items.splice(0, f.items.length, { type: "user_message", text: "Inspect only" }, ...items); f.cite.splice(0, f.cite.length, ...cite);
    const job = await f.load((await f.start("What is missing?")).id);
    assert.equal(job.report?.reflection?.verdict, "BLOCKED", job.error ?? job.stage);
    return job;
  };
  try {
    const running = await run([{ ...command, status: "running" }], ["a:e:2-2"]);
    assert.deepEqual(running.evidence!.map(row => row.unfinished), [true]);
    f.items.push({ ...command, status: "completed" });
    const ended = await reviewReflection(f.api, running);
    assert.ok(ended.status === "moved" && ended.newSteps === 1 && ended.evidenceRef === "a:e:2-3", JSON.stringify(ended));
    const failed = { ...command, status: "failed", detail: { ...command.detail, exitCode: 1 } };
    const writing = await run([failed, written("The check ")], ["a:e:2-2", "a:e:3-3"]);
    assert.deepEqual(writing.evidence!.map(row => row.unfinished), [undefined, true]);
    f.items.push(written("needs a token."));
    const said = await reviewReflection(f.api, writing);
    assert.ok(said.status === "moved" && said.newSteps === 1 && said.evidenceRef === "a:e:3-4", JSON.stringify(said));
    // A message with something after it was finished: another text in its place is other evidence.
    const settled = await run([failed, written("The check fails."), { ...failed, callId: "again" }], ["a:e:2-2", "a:e:3-3"]);
    assert.deepEqual(settled.evidence!.map(row => row.unfinished), [undefined, undefined]);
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
