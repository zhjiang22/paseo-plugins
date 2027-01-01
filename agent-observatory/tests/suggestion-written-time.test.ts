import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import { writtenAt, type InsightJob, type InsightReport } from "../shared/insights";
import { getInsightOverview, getInsightSuggestions, suggestionJobSchema, suggestionSummarySchema, type SuggestionJob, type SuggestionReport } from "../shared/insight-overview";
import type { InsightManager } from "../server/insights";
import { InsightStorage } from "../server/insight-storage";
import { summarizeSuggestion } from "../server/insight-overview";
import { deferred, reached, watchedManager } from "./insight-wait";

/** Queued at QUEUED, reports read at READ, written at WRITTEN, an action marked at MARKED (#101). */
const QUEUED = Date.parse("2026-09-23T12:00:00Z"), READ = QUEUED + 20 * 60_000, WRITTEN = READ + 5 * 60_000, MARKED = WRITTEN + 3 * 3_600_000;
const iso = (value: number) => new Date(value).toISOString();
const report: InsightReport = { summary: "检查了两次同一失败", health: "watch", confidence: "high",
  findings: [{ id: "f1", severity: "medium", category: "quality", title: "补齐验证", detail: "缺少回归检查", evidence: ["r3"], recommendation: "新增回归检查" }], strengths: [], nextActions: [], limitations: [] };
const action = (id: string): SuggestionReport["actions"][number] => ({ id, title: `补齐验证入口 ${id}`, why: "减少重复检查", steps: ["确认检查命令"], scope: "workflow", impact: "high", effort: "small",
  projects: [], evidence: ["R1#f1"], instruction: null, task: null });
const suggestion: SuggestionReport = { headline: "统一验证入口", summary: "多个会话可改进验证", themes: [], actions: [action("action1"), action("action2")], wins: [], watch: [] };
const seed = (id: string): InsightJob => ({ id, agentId: id, agentTitle: id, projectName: "Project", createdAt: iso(QUEUED - 3_600_000), updatedAt: iso(QUEUED - 3_600_000),
  status: "completed", trigger: "manual", stage: "完成", eligibility: null, coverage: null, report, model: "grok-4.7", effort: "xhigh", usage: null, error: null });
const paseo = { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) } } as unknown as PaseoApi;
/** A completed set as 2.21.0 saved it: no completedAt. */
const older = (patch: Partial<SuggestionJob> = {}): SuggestionJob => ({ id: "older", createdAt: iso(QUEUED), updatedAt: iso(WRITTEN), status: "completed", trigger: "manual", stage: "建议已生成",
  window: { days: 7, from: iso(QUEUED - 6 * 86_400_000), to: iso(READ), reports: 2, findings: 2, agents: 2, timeZone: null },
  runner: { kind: "grok", label: "Grok 4.7 · xhigh", provider: null, model: "grok-4.7", thinkingOptionId: "xhigh", modeId: null, sessionAgentId: null },
  usage: null, error: null, report: suggestion, evidence: {}, basis: ["one", "two"], ...patch });

/** Managers over one data directory: `open` starts the plugin on what is saved there. */
async function host(saved?: SuggestionJob[]) {
  const directory = await mkdtemp(join(tmpdir(), "suggestion-time-")), storage = new InsightStorage(directory), file = join(directory, "insight-suggestions.json");
  const settings = { autoEnabled: false, minTurns: 3, minTools: 3, cooldownHours: 6, runner: { kind: "grok" as const } };
  await storage.saveSettings(settings); await storage.save({ settings, jobs: [seed("one"), seed("two")], cooldowns: {}, activity: {}, revision: 1 }); await storage.close();
  if (saved) await writeFile(file, JSON.stringify({ version: 1, jobs: saved }));
  const clock = { now: saved ? MARKED : QUEUED }; let manager: InsightManager | undefined;
  return {
    clock, saved: async (id: string) => (JSON.parse(await readFile(file, "utf8")).jobs as SuggestionJob[]).find(job => job.id === id)!,
    async open(run: () => Promise<string> = async () => JSON.stringify(suggestion)) {
      await manager?.close();
      return manager = watchedManager({ directory, now: () => clock.now, findBinary: async () => "/fake/grok", run });
    },
    close: async () => { await manager?.close(); await rm(directory, { recursive: true, force: true }); },
  };
}
/** What the page reads, through the RPC contracts: the overview's summary and the detail's job. */
async function shown(manager: InsightManager, id: string) {
  const overview = getInsightOverview.output.parse(await manager.overview(paseo, 7, 0)), detail = getInsightSuggestions.output.parse(await manager.suggestions(id));
  assert.ok(overview.mode === "full" && overview.suggestions?.id === id, "the overview has the set");
  assert.ok(detail.job, "the detail has the set");
  assert.deepEqual(detail.history.find(item => item.id === id), overview.suggestions, "the history has the same summary");
  return { overview: overview.suggestions.completedAt, detail: writtenAt(detail.job, detail.job.feedback), summary: overview.suggestions, job: detail.job };
}

test("marking actions leaves the time the suggestions were written, also after a reload (#101)", async () => {
  const f = await host();
  try {
    const entered = deferred(), reply = deferred<string>();
    let manager = await f.open(() => { entered.resolve(); return reply.promise; });
    // The clock moves on before the run ends: neither the queueing nor the read is the written time.
    const { id } = await manager.suggest(paseo, 7); await entered.promise;
    assert.equal((await manager.suggestions(id)).job!.completedAt, undefined); assert.equal((await manager.suggestions(id)).history[0].completedAt, undefined, "a running set has not been written");
    f.clock.now = WRITTEN; reply.resolve(JSON.stringify(suggestion));
    await reached(manager, async () => (await manager.suggestions(id)).job, "completed");
    const fresh = await shown(manager, id);
    assert.equal(fresh.overview, iso(WRITTEN)); assert.equal(fresh.detail, iso(WRITTEN));
    // Recorded as the set is finished, not only once it is marked.
    assert.equal(fresh.job.completedAt, iso(WRITTEN));
    // Adopted, then done, then open again: each mark has its own time, the set keeps its own.
    for (const [index, status] of (["adopted", "done", "open"] as const).entries()) {
      f.clock.now = MARKED + index * 60_000;
      const answer = await manager.actionFeedback(id, "action1", status), after = await shown(manager, id);
      assert.equal(answer.completedAt, iso(WRITTEN)); assert.equal(answer.feedback!.action1.updatedAt, iso(f.clock.now)); assert.equal(answer.updatedAt, iso(f.clock.now));
      assert.equal(after.overview, iso(WRITTEN)); assert.equal(after.detail, iso(WRITTEN));
    }
    f.clock.now = MARKED + 86_400_000; manager = await f.open();
    const reloaded = await shown(manager, id);
    assert.equal(reloaded.overview, iso(WRITTEN)); assert.equal(reloaded.detail, iso(WRITTEN)); assert.equal(reloaded.job.feedback!.action1.updatedAt, iso(MARKED + 120_000));
  } finally { await f.close(); }
});

test("an older set nobody marked was written at updatedAt, and keeps that once it is marked (#101)", async () => {
  const f = await host([older()]);
  try {
    let manager = await f.open();
    assert.equal((await manager.state()).persistenceError, null);
    const before = await shown(manager, "older");
    assert.equal(before.overview, iso(WRITTEN)); assert.equal(before.detail, iso(WRITTEN));
    await manager.actionFeedback("older", "action1", "dismissed");
    const marked = await shown(manager, "older");
    assert.equal(marked.overview, iso(WRITTEN)); assert.equal(marked.detail, iso(WRITTEN)); assert.equal(marked.job.updatedAt, iso(MARKED));
    assert.equal((await f.saved("older")).completedAt, iso(WRITTEN));
    f.clock.now += 86_400_000; manager = await f.open(); await manager.actionFeedback("older", "action2", "done");
    const again = await shown(manager, "older");
    assert.equal(again.overview, iso(WRITTEN)); assert.equal(again.detail, iso(WRITTEN));
  } finally { await f.close(); }
});

test("an older set marked before its time was kept claims no written time, however often it is marked again (#101)", async () => {
  // "open" is a mark too: taking one back moved updatedAt as well.
  for (const status of ["adopted", "open"] as const) {
    const f = await host([older({ updatedAt: iso(MARKED - 60_000), feedback: { action1: { status, updatedAt: iso(MARKED - 60_000) } } })]);
    try {
      let manager = await f.open();
      assert.equal((await manager.state()).persistenceError, null);
      const before = await shown(manager, "older");
      assert.equal(before.overview, undefined, `${status}: the overview has no written time`); assert.equal(before.detail, null, `${status}: nor has the detail`);
      await manager.actionFeedback("older", "action2", "done"); manager = await f.open();
      const after = await shown(manager, "older");
      assert.equal(after.overview, undefined); assert.equal(after.detail, null); assert.equal("completedAt" in await f.saved("older"), false);
      // What the page shows instead: when the run read the reports, which marking does not move.
      assert.equal(after.summary.window.to, iso(READ)); assert.equal(after.job.window.to, iso(READ));
    } finally { await f.close(); }
  }
});

test("only a completed set has a written time (#101)", () => {
  for (const status of ["queued", "collecting", "analyzing", "failed", "canceled", "skipped"] as const)
    assert.equal("completedAt" in summarizeSuggestion(older({ status, report: null })), false, status);
  assert.equal(summarizeSuggestion(older()).completedAt, iso(WRITTEN));
});

test("hosts and clients from before and after the field read each other (#101)", () => {
  const marked = older({ completedAt: iso(WRITTEN), updatedAt: iso(MARKED), feedback: { action1: { status: "done", updatedAt: iso(MARKED) } } }), summary = summarizeSuggestion(marked);
  const earlierJob = suggestionJobSchema.omit({ completedAt: true }), earlierSummary = suggestionSummarySchema.omit({ completedAt: true });
  // An older client drops the field and reads the rest.
  const { completedAt: _job, ...jobRest } = marked, { completedAt: _summary, ...summaryRest } = summary;
  assert.deepEqual(earlierJob.parse(marked), jobRest); assert.deepEqual(earlierSummary.parse(summary), summaryRest);
  // A newer client reads an older host: no field in the summary, so no written time; the detail still tells by its feedback.
  assert.equal(suggestionSummarySchema.parse(summaryRest).completedAt, undefined);
  assert.equal(writtenAt(suggestionJobSchema.parse(jobRest), jobRest.feedback), null);
  assert.equal(writtenAt(suggestionJobSchema.parse(older()), undefined), iso(WRITTEN));
});
