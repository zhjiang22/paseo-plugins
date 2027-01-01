import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import { summarizeInsight } from "../server/insight-storage";
import type { InsightManager, InsightManagerOptions } from "../server/insights";
import { getInsightReport, listInsightJobs, type InsightJob, type InsightReport } from "../shared/insights";
import type { SessionTrajectory } from "../shared/trajectory";
import { deferred, reached, watchedManager } from "./insight-wait";

// Issue #100: a report may be called current only while the turn counter its baseline was read from is still there.
const epoch = Date.parse("2026-12-31T12:00:00Z"), iso = (minutes = 0) => new Date(epoch + minutes * 60_000).toISOString(), at = iso();
const report: InsightReport = { summary: "Checks passed.", health: "healthy", confidence: "high", strengths: [], nextActions: [], limitations: [],
  findings: [{ id: "f", severity: "low", category: "quality", title: "Keep checking", detail: "The tests ran", evidence: ["r3"], recommendation: "Go on" }] };
const trajectory = (id: string): SessionTrajectory => ({ agent: { id, title: id, provider: "test", model: null, cwd: "/repo", workspaceId: "w", archivedAt: null, status: "idle", attentionReason: "finished" },
  project: { id: "p", name: "p", rootPath: "/repo" }, capturedAt: at,
  rows: Array.from({ length: 12 }, (_, seq) => ({ ref: `r${seq}`, epoch: "e", seqStart: seq, seqEnd: seq, at, turnId: `turn-${seq >> 2}`, kind: seq < 3 ? "user_message" : seq < 6 ? "tool_call" : "assistant_message", text: `evidence ${seq}`, toolName: seq >= 3 && seq < 6 ? "test" : null, toolStatus: null })),
  coverage: { complete: true, hasOlder: false, hasNewer: false, gap: false, truncated: false, reason: null, projectedItems: 12, characters: 144, pages: 1, firstAt: at, lastAt: at, epoch: "e" },
  counts: { userTurns: 3, tools: 3, assistantMessages: 6, toolFailures: 0, errors: 0, observedTurnIds: 3 }, completionEvidence: { kind: "attention_finished", at } });
const paseo = {} as PaseoApi, LIMIT = 2_000;

/** A data directory and the managers opened on it one after the other. */
async function host(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "observatory-freshness-")), opened: InsightManager[] = [];
  t.after(async () => { for (const manager of opened) await manager.close(); await rm(directory, { recursive: true, force: true }); });
  const index = join(directory, "insight-index.json");
  return { directory, index,
    async open(options: InsightManagerOptions = {}) {
      await opened.at(-1)?.close();
      const manager = watchedManager({ directory, now: () => epoch, findBinary: async () => "/fake", fetch: async (_paseo, id) => trajectory(id), run: async () => JSON.stringify(report), ...options });
      opened.push(manager); await manager.state();
      return manager;
    },
    /** The agents whose counters the index has, oldest first. */
    async counted(): Promise<string[]> { return Object.keys(JSON.parse(await readFile(index, "utf8")).activity); } };
}
const turn = (manager: InsightManager, id: string, turns = 1) => { for (let n = 0; n < turns; n++) { manager.turnStarted(id); manager.turnEnded(id); } };
/** That many other agents take a turn each, and everything is saved. */
async function crowd(manager: InsightManager, name: string, size = LIMIT) { for (let n = 0; n < size; n++) turn(manager, `${name}-${n}`); await manager.configure(false); }
const wait = (manager: InsightManager, id: string, ...statuses: string[]) => reached(manager, async () => (await manager.report(id)).job, ...statuses);
async function analyze(manager: InsightManager, agentId: string): Promise<InsightJob> {
  const { id } = await manager.start(paseo, agentId, "manual", undefined, "full"), job = await wait(manager, id, "completed");
  await manager.idle();
  return job;
}
/** State and number of new turns, the same in the report, the list and the full state, and as the RPCs let them through. */
async function freshness(manager: InsightManager, jobId: string) {
  const { job } = getInsightReport.output.parse(await manager.report(jobId)), { jobs } = listInsightJobs.output.parse(await manager.list());
  assert.deepEqual(jobs.find(item => item.id === jobId)!.freshness, job!.freshness);
  assert.deepEqual((await manager.state()).jobs.find(item => item.id === jobId)!.freshness, job!.freshness);
  return [job!.freshness!.state, job!.freshness!.newTurns];
}

test("a report's agent keeps its counter past 2,000 other agents, and over a restart", async t => {
  const f = await host(t); let manager = await f.open();
  turn(manager, "moved", 5); turn(manager, "quiet", 5);
  const moved = await analyze(manager, "moved"), quiet = await analyze(manager, "quiet");
  assert.deepEqual([moved.source?.observedTurnCounter, moved.source?.observedGeneration], [5, 10]);
  turn(manager, "moved"); await crowd(manager, "a");
  assert.deepEqual(await freshness(manager, moved.id), ["new_activity", 1]); assert.deepEqual(await freshness(manager, quiet.id), ["current", 0]);
  turn(manager, "moved");
  assert.deepEqual(await freshness(manager, moved.id), ["new_activity", 2]);
  manager = await f.open();
  assert.deepEqual(await freshness(manager, moved.id), ["new_activity", 2]); assert.deepEqual(await freshness(manager, quiet.id), ["current", 0]);
  await crowd(manager, "b");
  assert.deepEqual(await freshness(manager, moved.id), ["new_activity", 2]); assert.deepEqual(await freshness(manager, quiet.id), ["current", 0]);
  turn(manager, "quiet");
  assert.deepEqual(await freshness(manager, quiet.id), ["new_activity", 1]);
});

test("agents without a report still share 2,000 counters, the newest kept", async t => {
  const f = await host(t), manager = await f.open();
  turn(manager, "reported"); await analyze(manager, "reported");
  turn(manager, "gone"); turn(manager, "back"); await crowd(manager, "a", LIMIT - 1); turn(manager, "back"); await manager.configure(false);
  const counted = await f.counted();
  assert.equal(counted.length, LIMIT + 1);
  assert.deepEqual(counted.slice(0, 2), ["reported", "a-0"]); assert.equal(counted.at(-1), "back"); assert.ok(!counted.includes("gone"));
});

test("a queued and a running analysis keep their agents' counters, and an unfinished one that ends gives its up", async t => {
  const f = await host(t), gate = deferred();
  const manager = await f.open({ run: async () => { await gate.promise; return JSON.stringify(report); } });
  try {
    for (const id of ["running", "queued", "dropped"]) turn(manager, id, 3);
    const jobs = new Map<string, string>();
    for (const id of ["running", "queued", "dropped"]) jobs.set(id, (await manager.start(paseo, id)).id);
    await wait(manager, jobs.get("running")!, "analyzing");
    turn(manager, "running"); await crowd(manager, "a");
    assert.deepEqual((await f.counted()).filter(id => !id.startsWith("a-")).sort(), ["dropped", "queued", "running"]);
    await manager.cancel(jobs.get("dropped")!); await manager.configure(false);
    assert.ok(!(await f.counted()).includes("dropped"));
    gate.resolve();
    await wait(manager, jobs.get("running")!, "completed");
    const queued = await wait(manager, jobs.get("queued")!, "completed");
    // The turn that began after the running analysis took its baseline is still counted.
    assert.deepEqual(await freshness(manager, jobs.get("running")!), ["new_activity", 1]);
    assert.equal(queued.source?.observedTurnCounter, 3); assert.deepEqual(await freshness(manager, queued.id), ["current", 0]);
  } finally { gate.resolve(); }
});

test("an automatic analysis still gives way to a turn that began while it read, with 2,000 other agents about", async t => {
  const f = await host(t), gate = deferred(), entered = deferred();
  const manager = await f.open({ fetch: async (_paseo, id) => { entered.resolve(); await gate.promise; return trajectory(id); } });
  try {
    await manager.configure(true); turn(manager, "auto", 5);
    const { id } = await manager.start(paseo, "auto", "auto");
    await entered.promise; turn(manager, "auto");
    for (let n = 0; n < LIMIT; n++) turn(manager, `a-${n}`);
    await manager.configure(true); gate.resolve();
    assert.equal((await wait(manager, id, "skipped")).report, null);
  } finally { gate.resolve(); }
});

test("a report made before any recorded activity stays current until the next turn, also after a restart", async t => {
  const f = await host(t); let manager = await f.open();
  const job = await analyze(manager, "new");
  assert.deepEqual([job.source?.observedTurnCounter, job.source?.observedGeneration], [0, 0]);
  assert.deepEqual(await freshness(manager, job.id), ["current", 0]);
  await crowd(manager, "a"); assert.deepEqual(await freshness(manager, job.id), ["current", 0]);
  manager = await f.open(); assert.deepEqual(await freshness(manager, job.id), ["current", 0]);
  turn(manager, "new"); assert.deepEqual(await freshness(manager, job.id), ["new_activity", 1]);
  manager = await f.open(); assert.deepEqual(await freshness(manager, job.id), ["new_activity", 1]);
});

for (const [name, lose] of [["unreadable", (index: string) => writeFile(index, "{broken")], ["missing", (index: string) => rm(index)]] as const)
  test(`reports recovered from their files without an index (${name}) are unknown until the next turn, and never current again`, async t => {
    const f = await host(t); let manager = await f.open();
    turn(manager, "a", 5);
    const old = await analyze(manager, "a"), zero = await analyze(manager, "zero");
    await manager.close(); await lose(f.index);
    for (const _ of ["recovered", "opened again"]) {
      manager = await f.open();
      for (const { id } of [old, zero]) assert.deepEqual(await freshness(manager, id), ["unknown", null]);
    }
    await crowd(manager, "a"); assert.deepEqual(await freshness(manager, old.id), ["unknown", null]);
    // The counter starts again: behind the old baseline of 5 turns, level with it, then past it.
    for (let turns = 1; turns <= 7; turns++) {
      turn(manager, "a"); assert.deepEqual(await freshness(manager, old.id), ["new_activity", null], `${turns} turns since`);
      if (turns === 1 || turns === 5 || turns === 7) { manager = await f.open(); assert.deepEqual(await freshness(manager, old.id), ["new_activity", null], `${turns} turns since, opened again`); }
    }
    // A new report has a baseline of its own and counts from there.
    const next = await analyze(manager, "a");
    assert.deepEqual(await freshness(manager, next.id), ["current", 0]); assert.deepEqual(await freshness(manager, old.id), ["new_activity", null]);
    turn(manager, "a"); manager = await f.open();
    assert.deepEqual(await freshness(manager, next.id), ["new_activity", 1]); assert.deepEqual(await freshness(manager, zero.id), ["unknown", null]);
  });

test("a turn that ends after its counter was lost is new activity", async t => {
  const f = await host(t); let manager = await f.open();
  const zero = await analyze(manager, "zero");
  await manager.close(); await writeFile(f.index, "{broken"); manager = await f.open();
  manager.turnEnded("zero");
  assert.deepEqual(await freshness(manager, zero.id), ["new_activity", null]);
});

type Counter = { turns: number; generation: number; latestTurnAt: string | null };
type Old = { observed?: [turns: number, generation?: number]; counter?: Counter; reviewer?: InsightJob["reviewer"]; want: [state: string, newTurns: number | null]; then: [state: string, newTurns: number | null] };
/** What version 2.21.0 leaves on disk: no counter has an id, and an agent nothing was recorded for has no counter. */
async function oldFiles(directory: string, cases: Record<string, Old>, others = 0) {
  const jobs = Object.entries(cases).map(([id, { observed, reviewer }]): InsightJob => ({ id, agentId: `agent of ${id}`, agentTitle: id, projectName: "p", createdAt: at, updatedAt: at, completedAt: at, status: "completed", trigger: "manual", stage: "done",
    eligibility: null, coverage: null, report, evidence: [], model: "grok-4.7", effort: "xhigh", usage: null, error: null, ...(reviewer ? { reviewer } : {}),
    ...(observed ? { source: { epoch: "e", endSeq: 11, capturedAt: at, userTurns: 3, lastTurnId: null, observedTurnCounter: observed[0], ...(observed[1] === undefined ? {} : { observedGeneration: observed[1] }) } } : {}) }));
  const counters = Object.entries(cases).flatMap(([id, { counter }]) => counter ? [[`agent of ${id}`, counter] as const] : []);
  const activity = Object.fromEntries([...Array.from({ length: others }, (_, n) => [`other-${n}`, { turns: 1, generation: 2, latestTurnAt: at }] as const), ...counters]);
  await mkdir(join(directory, "insight-reports"), { recursive: true });
  await writeFile(join(directory, "insight-settings.json"), JSON.stringify({ version: 2, settings: { autoEnabled: false, minTurns: 3, minTools: 3, cooldownHours: 6, runner: { kind: "auto" } } }));
  for (const job of jobs) await writeFile(join(directory, "insight-reports", `${createHash("sha256").update(job.id).digest("hex")}.json`), JSON.stringify({ version: 1, job }));
  await writeFile(join(directory, "insight-index.json"), JSON.stringify({ version: 2, revision: 7, jobs: jobs.map(summarizeInsight), cooldowns: {}, activity }));
}
const counter = (turns: number, generation: number, minutes: number | null): Counter => ({ turns, generation, latestTurnAt: minutes === null ? null : iso(minutes) });
/** Each case as it reads at once, after another start, and after the agent's next turn. */
async function readOld(t: TestContext, cases: Record<string, Old>, others?: number) {
  const f = await host(t); await oldFiles(f.directory, cases, others);
  for (const _ of ["first start", "second start"]) {
    const manager = await f.open();
    assert.equal((await manager.state()).persistenceError, null);
    for (const [id, { want }] of Object.entries(cases)) assert.deepEqual(await freshness(manager, id), want, `${id}, ${_}`);
  }
  let manager = await f.open();
  for (const id of Object.keys(cases)) turn(manager, `agent of ${id}`);
  for (const [id, { then }] of Object.entries(cases)) assert.deepEqual(await freshness(manager, id), then, `${id}, after a turn`);
  manager = await f.open();
  for (const [id, { then }] of Object.entries(cases)) assert.deepEqual(await freshness(manager, id), then, `${id}, after a turn and a start`);
}
const reviewer = { provider: "codex", model: "gpt-6", account: "LabA", workspaceId: "blank", thinkingOptionId: null };

test("reports of older versions keep what their counters can show, and lose what they cannot", t => readOld(t, {
  // Nothing wrong with these: they read as they did.
  unchanged: { observed: [5, 10], counter: counter(5, 10, -5), want: ["current", 0], then: ["new_activity", 1] },
  ahead: { observed: [5, 10], counter: counter(7, 14, 9), want: ["new_activity", 2], then: ["new_activity", 3] },
  "turn ended": { observed: [5, 9], counter: counter(5, 10, -5), want: ["new_activity", 0], then: ["new_activity", 1] },
  "nothing recorded": { observed: [0, 0], want: ["current", 0], then: ["new_activity", 1] },
  "before generations": { observed: [5], counter: counter(5, 10, -5), want: ["current", 0], then: ["new_activity", 1] },
  "without a source": { counter: counter(5, 10, 9), want: ["unknown", null], then: ["unknown", null] },
  reflection: { observed: [5, 10], counter: counter(7, 14, 9), reviewer, want: ["unknown", 2], then: ["unknown", 3] },
  // The counter is gone, or started again: behind the baseline, and level with it by chance, when its last turn began after the report.
  lost: { observed: [5, 10], want: ["unknown", null], then: ["new_activity", null] },
  behind: { observed: [5, 10], counter: counter(2, 4, 9), want: ["new_activity", null], then: ["new_activity", null] },
  level: { observed: [5, 10], counter: counter(5, 10, 9), want: ["new_activity", null], then: ["new_activity", null] },
}));

test("where an older version had reached the limit, a counter it dropped may be any that is ahead or missing", t => readOld(t, {
  unchanged: { observed: [5, 10], counter: counter(5, 10, -5), want: ["current", 0], then: ["new_activity", 1] },
  ahead: { observed: [5, 10], counter: counter(7, 14, 9), want: ["new_activity", null], then: ["new_activity", null] },
  "nothing recorded": { observed: [0, 0], want: ["unknown", null], then: ["new_activity", null] },
}, LIMIT - 2));

test("two reports of one agent are each held against their own baseline", async t => {
  const f = await host(t); let manager = await f.open();
  turn(manager, "a", 2); const first = await analyze(manager, "a");
  turn(manager, "a", 3); const second = await analyze(manager, "a");
  for (const _ of ["same manager", "opened again"]) {
    assert.deepEqual(await freshness(manager, first.id), ["new_activity", 3]); assert.deepEqual(await freshness(manager, second.id), ["current", 0]);
    manager = await f.open();
  }
});
