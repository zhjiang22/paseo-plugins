import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { feedbackOn, sharedFindingId, uniqueFindingIds } from "../shared/finding-ids";
import type { SuggestionEvidence, SuggestionJob, SuggestionReport } from "../shared/insight-overview";
import type { InsightJob, InsightReport } from "../shared/insights";
import type { SessionTrajectory, WebRow } from "../shared/trajectory";
import { parseInsightText } from "../server/insight-analysis";
import { InsightStorage, summarizeInsight } from "../server/insight-storage";
import { collectSuggestionContext, parseSuggestionText } from "../server/insight-suggestions";
import { SuggestionStorage } from "../server/insight-suggestions-storage";
import { InsightManager, type InsightManagerOptions } from "../server/insights";
import { reached, watchedManager } from "./insight-wait";

const epoch = Date.parse("2026-12-20T12:00:00Z"), at = new Date(epoch).toISOString(), ago = (minutes: number) => new Date(epoch - minutes * 60_000).toISOString();
type Finding = InsightReport["findings"][number];
const finding = (id: string, title: string, evidence = ["r3"]): Finding => ({ id, severity: "high", category: "failure", title, detail: `${title}：细节`, evidence, recommendation: `处理${title}` });
const report = (...findings: Finding[]): InsightReport => ({ summary: "需要核对两处失败", health: "watch", confidence: "high", findings, strengths: ["已有验证"], nextActions: [], limitations: [] });
const ids = (value: InsightReport | null | undefined) => value?.findings.map(item => item.id);
const resolved = { status: "resolved" as const, updatedAt: ago(10) };

/** A report as 2.21.0 saved it: two findings with one id, marked resolved once, and a third finding with its own. */
const duplicated = (id: string, patch: Partial<InsightJob> = {}): InsightJob => ({ id, agentId: `agent-${id}`, agentTitle: `会话 ${id}`, projectName: "Project", createdAt: ago(60), updatedAt: ago(10), completedAt: ago(55),
  status: "completed", trigger: "manual", stage: "完成", eligibility: null, coverage: null, report: report(finding("f1", "甲", ["r3"]), finding("f1", "乙", ["r4"]), finding("f2", "丙", ["r5"])),
  evidence: ["r3", "r4", "r5"].map(ref => ({ ref, at, kind: "tool_call", toolName: "test", text: `output ${ref}` })), findingFeedback: { f1: resolved },
  source: { epoch: "e", endSeq: 11, capturedAt: ago(56), userTurns: 3, lastTurnId: null, observedTurnCounter: 0, observedGeneration: 0 },
  model: "grok-4.7", effort: "xhigh", usage: null, error: null, ...patch });
const trajectory = (id: string, start = 0): SessionTrajectory => ({ agent: { id, title: id, cwd: "/repo", workspaceId: "w", archivedAt: null, provider: "fake", model: null, status: "idle", attentionReason: "finished" },
  project: { id: "p", name: "Project", rootPath: "/repo" }, capturedAt: at,
  rows: Array.from({ length: 12 }, (_, i) => ({ ref: `r${start + i}`, epoch: "e", seqStart: start + i, seqEnd: start + i, at, turnId: null, kind: i < 3 ? "user_message" : i < 6 ? "tool_call" : "assistant_message", text: "执行结果", toolName: null, toolStatus: null })),
  coverage: { complete: true, hasOlder: false, hasNewer: false, gap: false, truncated: false, reason: null, projectedItems: 12, characters: 100, pages: 1, firstAt: at, lastAt: at, epoch: "e" },
  counts: { userTurns: 3, tools: 3, assistantMessages: 6, toolFailures: 0, errors: 0, observedTurnIds: 3 }, completionEvidence: { kind: "attention_finished", at } });

const paseo = {} as PaseoApi;
async function fixture({ jobs = [], suggestions = [], ...options }: InsightManagerOptions & { jobs?: InsightJob[]; suggestions?: SuggestionJob[] } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "finding-ids-")), storage = new InsightStorage(directory), sets = new SuggestionStorage(directory);
  const settings = { autoEnabled: false, minTurns: 3, minTools: 3, cooldownHours: 6, runner: { kind: "grok" as const } };
  await storage.saveSettings(settings); await storage.save({ settings, jobs, cooldowns: {}, activity: {}, revision: 1 }); await storage.close();
  await sets.save(suggestions); await sets.close();
  const manager = watchedManager({ directory, now: () => epoch, findBinary: async () => "/fake/grok", fetch: async (_p, id) => trajectory(id), run: async () => "{}", ...options });
  return { directory, manager, close: async () => { await manager.close(); await rm(directory, { recursive: true, force: true }); } };
}
const completed = (manager: InsightManager, id: string) => reached(manager, async () => (await manager.report(id)).job, "completed");
const overviewOf = async (manager: InsightManager) => { const value = await manager.overview(paseo, 7, 0); assert.equal(value.mode, "full"); if (value.mode !== "full") throw new Error("full expected"); return value; };
const savedReports = async (directory: string): Promise<InsightJob[]> => Promise.all((await readdir(join(directory, "insight-reports"))).map(async name => JSON.parse(await readFile(join(directory, "insight-reports", name), "utf8")).job));

test("every finding gets an id of its own, and only ids that are blank or repeated change (#98)", () => {
  const cases: [string[], string[]][] = [
    [[], []], [["f1", "f2"], ["f1", "f2"]], [["f1"], ["f1"]],
    [["f1", "f1"], ["f1-1", "f1-2"]], [["f1", "x", "f1", "f1"], ["f1-1", "x", "f1-2", "f1-3"]],
    // Blank ones, and those that differ only in the white space around them, which a model drops when it repeats a ref.
    [["", ""], ["finding-1", "finding-2"]], [[" ", "\t\n"], ["finding-1", "finding-2"]], [[""], ["finding-1"]], [["f1", " f1 "], ["f1-1", "f1-2"]], [["f1 "], ["f1"]],
    // A numbered id is never one that the report already has.
    [["f1", "f1", "f1-1"], ["f1-2", "f1-3", "f1-1"]], [["f1-2", "f1", "f1 "], ["f1-2", "f1-1", "f1-3"]], [["", "finding-1"], ["finding-2", "finding-1"]],
    [["a", "a", "a-1", "a-1"], ["a-2", "a-3", "a-1-1", "a-1-2"]], [["F1", "f1"], ["F1", "f1"]],
  ];
  for (const [given, expected] of cases) {
    const result = uniqueFindingIds(given.map(id => ({ id })));
    assert.deepEqual(result, expected, JSON.stringify(given));
    assert.deepEqual(uniqueFindingIds(result.map(id => ({ id }))), result, `a second pass changes nothing: ${JSON.stringify(given)}`);
  }
  // Twelve of the longest id the schema allows: still within it, and still all different.
  const long = uniqueFindingIds(Array.from({ length: 12 }, () => ({ id: "x".repeat(80) })));
  assert.equal(new Set(long).size, 12); assert.ok(long.every(id => id.length === 80));
});

test("a reply that repeats or leaves out finding ids is accepted whole, each finding with its own id and evidence (#98)", () => {
  const references = new Set(["r1", "r2", "r3"]);
  const parse = (...given: [string, string, string[]][]) => parseInsightText(JSON.stringify(report(...given.map(([id, title, evidence]) => finding(id, title, evidence)))), references).report;
  for (const [first, second] of [["f1", "f1"], ["", ""], ["  ", "  "], ["", "  "], ["f1", "f1 "]]) {
    const value = parse([first, "甲", ["r1"]], [second, "乙", ["r2"]]);
    assert.equal(new Set(ids(value)!.map(id => id.trim()).filter(Boolean)).size, 2, JSON.stringify([first, second]));
    assert.deepEqual(value.findings.map(item => [item.title, item.detail, item.evidence]), [["甲", "甲：细节", ["r1"]], ["乙", "乙：细节", ["r2"]]]);
    assert.equal(value.confidence, "high"); assert.deepEqual(value.limitations, []);
  }
  // Ids that masking made equal, and a repeated one whose other finding was left out for lack of evidence.
  const masked = ids(parse(["sk-fake0123456789abcdef", "甲", ["r1"]], ["sk-fake9876543210fedcba", "乙", ["r2"]]))!;
  assert.equal(new Set(masked).size, 2); assert.ok(masked.every(id => id.startsWith("[credential redacted]-")));
  assert.deepEqual(ids(parse(["f1", "甲", ["invented"]], ["f1", "乙", ["r2"]])), ["f1"]);
});

test("a repaired id leaves each web-based claim with the finding that made it (#98)", () => {
  const row = (page: number, text: string): WebRow => ({ query: null, pages: [{ page, title: `网页 ${page}`, url: `https://example.com/${page}`, link: true }], text: [text] });
  const web = new Map([["r1", row(1, "Widget 2 requires Python 3.12.")], ["r2", row(2, "Gadget 7 was released in May.")]]);
  const claim = (ref: string, quote: string) => ({ text: quote, basis: "quote", ref, url: "", quote });
  // The first finding has no evidence and is dropped, so positions shift as well.
  const { report: value } = parseInsightText(JSON.stringify({ ...report(), findings: [
    { ...finding("f1", "无依据", ["invented"]), claims: [claim("invented", "Nothing to see here.")] },
    { ...finding("f1", "甲", ["r1"]), claims: [claim("r1", "Widget 2 requires Python 3.12.")] },
    { ...finding("f1", "乙", ["r2"]), claims: [claim("r2", "Gadget 7 was released in May.")] }, finding("", "丙", ["r3"]) ] }), new Set(["r1", "r2", "r3"]), web);
  assert.deepEqual(value.findings.map(item => [item.id, item.title, item.web?.claims.map(entry => [entry.quote, entry.ref]) ?? null, item.web?.pages.map(page => page.url) ?? null]), [
    ["f1-1", "甲", [["Widget 2 requires Python 3.12.", "r1"]], ["https://example.com/1"]], ["f1-2", "乙", [["Gadget 7 was released in May.", "r2"]], ["https://example.com/2"]], ["finding-1", "丙", null, null]]);
});

test("feedback on one of two findings the model gave the same id closes that one only, without a second model turn (#98)", async () => {
  let runs = 0;
  const f = await fixture({ jobs: [duplicated("other", { report: report(finding("f1", "另一份", ["r3"])), findingFeedback: undefined })],
    run: async () => { runs++; return JSON.stringify(report(finding("f1", "甲", ["r3"]), finding("f1", "乙", ["r4"]))); } });
  let restored: InsightManager | undefined;
  try {
    const { id } = await f.manager.start(paseo, "a"); const done = await completed(f.manager, id);
    assert.equal(runs, 1); assert.deepEqual(ids(done.report), ["f1-1", "f1-2"]);
    const marked = await f.manager.feedback(id, "f1-1", "resolved");
    assert.deepEqual(Object.keys(marked.findingFeedback!), ["f1-1"]); assert.equal(summarizeInsight(marked).resolvedFindings, 1);
    await assert.rejects(f.manager.feedback(id, "f1", "resolved"), /报告发现不存在/);
    const overview = await overviewOf(f.manager);
    assert.equal(overview.totals.resolvedFindings, 1); assert.deepEqual(overview.findings.filter(item => item.jobId === id).map(item => item.title), ["乙"]);
    await f.manager.close(); restored = new InsightManager({ directory: f.directory, now: () => epoch, findBinary: async () => "/fake" });
    const { jobs } = await restored.state(), context = collectSuggestionContext(jobs, 7, epoch), row = context.reports.find(item => item.jobId === id)!;
    assert.deepEqual(row.findings.map(item => [item.ref, item.title, item.status]), [[`${row.ref}#f1-1`, "甲", "resolved"], [`${row.ref}#f1-2`, "乙", "open"]]);
    for (const item of row.findings) assert.equal(context.references[item.ref].title, item.title);
  } finally { await restored?.close(); await f.close(); }
});

test("a saved report with a repeated id still loads, lists and opens, and its shared feedback counts for neither finding (#98)", async () => {
  const requests: { previousReview: { findings: { title: string }[] } }[] = [];
  const f = await fixture({ jobs: [duplicated("old")], fetch: async (_p, id) => trajectory(id, 12),
    run: async ({ prompt }) => { requests.push(JSON.parse(prompt.split("<trajectory_data>")[1].split("</trajectory_data>")[0])); return JSON.stringify(report(finding("f1", "丁", ["r15"]))); } });
  try {
    const before = (await f.manager.report("old")).job!, [listed] = (await f.manager.list()).jobs;
    assert.equal((await f.manager.state()).persistenceError, null);
    assert.deepEqual(before.report, duplicated("old").report); assert.equal(listed.findings, 3); assert.equal(listed.resolvedFindings, 0); assert.equal(listed.reportAvailable, true);
    const overview = await overviewOf(f.manager);
    assert.equal(overview.totals.openFindings, 3); assert.equal(overview.totals.resolvedFindings, 0); assert.deepEqual(overview.findings.map(item => item.title), ["甲", "乙", "丙"]);

    // A status for the shared id is refused and changes nothing; the finding with its own id takes one as before.
    for (const status of ["resolved", "open", "false_positive"] as const) await assert.rejects(f.manager.feedback("old", "f1", status), /多项发现共用同一个编号/);
    assert.deepEqual((await f.manager.report("old")).job, before);
    await assert.rejects(f.manager.feedback("old", "missing", "resolved"), /报告发现不存在/);
    const marked = await f.manager.feedback("old", "f2", "resolved");
    assert.equal(feedbackOn(marked, "f2")?.status, "resolved"); assert.equal(feedbackOn(marked, "f1"), undefined); assert.equal(sharedFindingId(marked.report, "f1"), true);
    assert.equal((await f.manager.list()).jobs[0].resolvedFindings, 1);
    const after = await overviewOf(f.manager);
    assert.equal(after.totals.openFindings, 2); assert.equal(after.totals.resolvedFindings, 1); assert.deepEqual(after.findings.map(item => item.title), ["甲", "乙"]);

    // Nothing on disk was rewritten but the new mark.
    const [saved] = await savedReports(f.directory);
    assert.deepEqual(saved.report, duplicated("old").report); assert.deepEqual(saved.findingFeedback!.f1, resolved);

    // The next analysis is told of both findings, and not of the one that is done.
    const next = await f.manager.start(paseo, "agent-old"); const done = await completed(f.manager, next.id);
    assert.deepEqual(requests[0].previousReview.findings.map(item => item.title), ["甲", "乙"]); assert.equal(done.reviewContext?.unresolvedFindings, 2);
  } finally { await f.close(); }
});

test("one blank id in a saved report is still its finding's own (#98)", async () => {
  const f = await fixture({ jobs: [duplicated("blank", { report: report(finding("", "甲"), finding("f2", "乙")), findingFeedback: { "": resolved } }),
    duplicated("blanks", { report: report(finding("", "甲"), finding("", "乙")), findingFeedback: { "": resolved } })] });
  try {
    assert.deepEqual((await overviewOf(f.manager)).findings.map(item => [item.jobId, item.title]), [["blank", "乙"], ["blanks", "甲"], ["blanks", "乙"]]);
    assert.equal((await f.manager.feedback("blank", "", "false_positive")).findingFeedback![""].status, "false_positive");
    await assert.rejects(f.manager.feedback("blanks", "", "resolved"), /多项发现共用同一个编号/);
    const context = collectSuggestionContext((await f.manager.state()).jobs, 7, epoch);
    for (const row of context.reports) for (const item of row.findings) { assert.match(item.ref, /^R\d#\S+$/); assert.equal(context.references[item.ref].title, item.title); }
  } finally { await f.close(); }
});

const suggestion = (...evidence: string[]): SuggestionReport => ({ headline: "先处理失败", summary: "多个会话有同类失败。",
  themes: [{ id: "t", title: "失败", detail: "反复失败。", category: "failure", severity: "high", trend: "recurring", evidence }],
  actions: [{ id: "a", title: "增加检查", why: "减少失败。", steps: ["加一条检查"], scope: "workflow", impact: "high", effort: "small", projects: [], evidence, instruction: null, task: null }], wins: [], watch: [] });
const source = (jobId: string, findingId: string | null, title: string): SuggestionEvidence => ({ jobId, findingId, agentId: `agent-${jobId}`, agentTitle: `会话 ${jobId}`, projectName: "Project", title, severity: findingId === null ? null : "high", category: findingId === null ? null : "failure" });
const set = (id: string, evidence: Record<string, SuggestionEvidence>, patch: Partial<SuggestionJob> = {}): SuggestionJob => ({ id, createdAt: ago(40), updatedAt: ago(39), status: "completed", trigger: "manual", stage: "建议已生成",
  window: { days: 7, from: ago(60), to: ago(40), reports: 2, findings: 6, agents: 2, timeZone: null }, runner: { kind: "grok", label: "Grok", provider: null, model: "grok-4.7", thinkingOptionId: "xhigh", modeId: null, sessionAgentId: null },
  usage: null, error: null, report: suggestion(...Object.keys(evidence)), evidence, basis: ["old", "x"], ...patch });

test("a suggestion ref names one finding, also of a saved report with a repeated id, and keeps naming it (#98)", () => {
  const jobs = [duplicated("old"), duplicated("x", { completedAt: ago(50), report: report(finding("f1", "另一份")), findingFeedback: { f1: resolved } })];
  const context = collectSuggestionContext(jobs, 7, epoch);
  assert.deepEqual(context.reports.map(row => row.findings.map(item => [item.ref, item.id, item.title, item.status])), [
    [["R1#f1-1", "f1-1", "甲", "open"], ["R1#f1-2", "f1-2", "乙", "open"], ["R1#f2", "f2", "丙", "open"]], [["R2#f1", "f1", "另一份", "resolved"]]]);
  assert.deepEqual(Object.fromEntries(Object.entries(context.references).map(([ref, item]) => [ref, item.findingId === null ? null : item.title])),
    { R1: null, "R1#f1-1": "甲", "R1#f1-2": "乙", "R1#f2": "丙", R2: null, "R2#f1": "另一份" });
  assert.deepEqual(context.aggregates.categories.find(row => row.category === "failure"), { category: "failure", high: 4, medium: 0, low: 0, open: 3, resolved: 1, falsePositive: 0 });
  // The id they shared is no ref any more: a reply that uses it loses the ref instead of citing the other finding.
  const { evidence } = parseSuggestionText(JSON.stringify(suggestion("R1#f1", "R1#f1-1", "R2#f1")), context.references);
  assert.deepEqual(Object.keys(evidence), ["R1#f1-1", "R2#f1"]); assert.equal(evidence["R1#f1-1"].title, "甲");

  // A later run maps what that set cited onto its own refs, where the reports stand in the other order.
  const later = collectSuggestionContext([{ ...jobs[0], findingFeedback: undefined, report: { ...jobs[0].report!, findings: jobs[0].report!.findings.map(item => ({ ...item, severity: "low" })) } },
    { ...jobs[1], findingFeedback: undefined }], 7, epoch, null, [set("s", evidence, { feedback: { a: { status: "done", updatedAt: ago(5) } } })]);
  assert.deepEqual(later.reports.map(row => row.jobId), ["x", "old"]);
  assert.deepEqual(later.earlier[0].evidence, ["R2#f1-1", "R1#f1"]); assert.equal(later.references["R2#f1-1"].title, "甲");
});

test("a saved suggestion that cites a repeated id gives the report, not the finding that happened to come last (#98)", async () => {
  // As 2.21.0 resolved it: one ref for both findings, with the title of the second.
  const evidence = { "R1#f1": source("old", "f1", "乙"), "R1#f2": source("old", "f2", "丙"), "R2#f1": source("x", "f1", "另一份"), "R3#f1": source("gone", "f1", "已清理"), R1: source("old", null, "需要核对两处失败") };
  const jobs = [duplicated("old"), duplicated("x", { completedAt: ago(50), report: report(finding("f1", "另一份")), findingFeedback: undefined })];
  const f = await fixture({ jobs, suggestions: [set("s", evidence)] });
  try {
    const shown = { ...evidence, "R1#f1": source("old", null, "需要核对两处失败") };
    for (const id of [undefined, "s"]) assert.deepEqual((await f.manager.suggestions(id)).job!.evidence, shown);
    assert.equal((await f.manager.suggestions("missing")).job, null);
    const marked = await f.manager.actionFeedback("s", "a", "done"); assert.deepEqual(f.manager.sourced(marked).evidence, shown);
    const saved = JSON.parse(await readFile(join(f.directory, "insight-suggestions.json"), "utf8")).jobs[0] as SuggestionJob;
    assert.deepEqual(saved.evidence, evidence);
    // The next run, where that report is R2, is told that the closed action cited it; the source of a report that is gone stays out.
    const next = collectSuggestionContext(jobs, 7, epoch, null, [saved]);
    assert.deepEqual(next.basis, ["x", "old"]); assert.deepEqual(next.earlier[0].evidence, ["R2", "R2#f2", "R1#f1"]);
  } finally { await f.close(); }
});

test("the same finding id in two reports stays valid, each with its own feedback and ref (#98)", async () => {
  const plain = (id: string, title: string) => duplicated(id, { report: report(finding("f1", title)), findingFeedback: undefined });
  const f = await fixture({ jobs: [plain("one", "甲"), plain("two", "乙")], run: async () => JSON.stringify(report(finding("f1", "丙"))) });
  try {
    await f.manager.feedback("one", "f1", "resolved"); await f.manager.feedback("two", "f1", "false_positive");
    const { id } = await f.manager.start(paseo, "three"); assert.deepEqual(ids((await completed(f.manager, id)).report), ["f1"]);
    const { jobs } = await f.manager.state(), status = (jobId: string) => feedbackOn(jobs.find(item => item.id === jobId)!, "f1")?.status;
    assert.deepEqual(["one", "two", id].map(status), ["resolved", "false_positive", undefined]);
    const overview = await overviewOf(f.manager);
    assert.deepEqual([overview.totals.openFindings, overview.totals.resolvedFindings, overview.totals.dismissedFindings], [1, 1, 1]); assert.deepEqual(overview.findings.map(item => [item.jobId, item.findingId]), [[id, "f1"]]);
    const context = collectSuggestionContext(jobs, 7, epoch), refs = context.reports.flatMap(row => row.findings.map(item => item.ref));
    assert.deepEqual(refs, ["R1#f1", "R2#f1", "R3#f1"]); for (const row of context.reports) assert.equal(context.references[`${row.ref}#f1`].jobId, row.jobId);
  } finally { await f.close(); }
});
