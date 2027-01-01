import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writtenAt, type InsightJob, type InsightReport } from "../shared/insights";
import type { SuggestionJob } from "../shared/insight-overview";
import { InsightManager } from "../server/insights";
import { InsightStorage } from "../server/insight-storage";
import { SuggestionStorage } from "../server/insight-suggestions-storage";
import { deferred } from "./insight-wait";

// Issue #99: a status the user gives a finding or a suggestion counts as saved only when the write that carries it is on disk.
const epoch = Date.parse("2026-09-23T12:00:00Z"), at = new Date(epoch - 3_600_000).toISOString();
const finding: InsightReport["findings"][number] = { id: "f1", severity: "medium", category: "quality", title: "补齐验证", detail: "缺少回归检查", evidence: ["r3"], recommendation: "新增回归检查" };
const report: InsightReport = { summary: "验证流程有可复用之处", health: "watch", confidence: "high", strengths: [], nextActions: [], limitations: [],
  findings: [finding, { ...finding, id: "f2" }] };
const job: InsightJob = { id: "job", agentId: "a", agentTitle: "a", projectName: "p", createdAt: at, updatedAt: at, status: "completed", trigger: "manual", stage: "完成",
  eligibility: null, coverage: null, report, model: "grok-4.7", effort: "xhigh", usage: null, error: null };
const set: SuggestionJob = { id: "set", createdAt: at, updatedAt: at, status: "completed", trigger: "manual", stage: "完成", window: { days: 7, from: at, to: at, reports: 2, findings: 1, agents: 1 },
  runner: { kind: "grok", provider: null, label: "Grok", model: null, thinkingOptionId: null, modeId: null, sessionAgentId: null }, usage: null, error: null, basis: [],
  report: { headline: "统一验证入口", summary: "可以改进验证流程", themes: [], wins: [], watch: [], actions: [{ id: "a1", title: "补齐验证入口", why: "减少重复检查", steps: [], scope: "workflow",
    impact: "high", effort: "small", projects: [], evidence: [], instruction: null, task: null }] } };
const settings = { autoEnabled: false, minTurns: 3, minTools: 3, cooldownHours: 6, runner: { kind: "grok" as const } };
/** Cut off by a shutdown: the next start marks it canceled, which a store that cannot write then still owes to its file. */
const cut = { id: "cut", status: "queued" as const, report: null };
const saved = { settings, jobs: [job, { ...job, ...cut }], cooldowns: {}, activity: {}, revision: 1 };

/** The same two steps for each store. `status` reads what one of its files says. */
const stores = {
  finding: { files: /insight-(reports|index)/, mark: (manager: InsightManager, status: "resolved" | "false_positive" = "resolved") => manager.feedback("job", "f1", status) as Promise<unknown>,
    read: async (manager: InsightManager) => (await manager.report("job")).job?.findingFeedback?.f1?.status ?? "open",
    status: (content: string) => (JSON.parse(content) as { job?: InsightJob }).job?.findingFeedback?.f1?.status ?? "open", file: /insight-reports/, marked: "resolved",
    written: async (manager: InsightManager) => { const { job: item } = await manager.report("job"); return writtenAt(item!, item!.findingFeedback); } },
  suggestion: { files: /insight-suggestions/, mark: (manager: InsightManager) => manager.actionFeedback("set", "a1", "done") as Promise<unknown>,
    read: async (manager: InsightManager) => (await manager.suggestions("set")).job?.feedback?.a1?.status ?? "open",
    status: (content: string) => (JSON.parse(content) as { jobs: SuggestionJob[] }).jobs.find(item => item.id === "set")?.feedback?.a1?.status ?? "open", file: /insight-suggestions/, marked: "done",
    written: async (manager: InsightManager) => { const { job: item } = await manager.suggestions("set"); return writtenAt(item!, item!.feedback); } },
};
const kinds = ["finding", "suggestion"] as const;
const NOT_SAVED = /没能写入磁盘，标记没有改变/;

/** Every write ends in a rename onto its file. `broken` refuses those whose file it matches; `before` runs ahead of each. */
function disk(t: TestContext) {
  const rename = fs.rename, state = { broken: null as RegExp | null, before: async (_to: string, _from: string) => {} };
  t.mock.method(fs, "rename", async (from: string, to: string) => {
    await state.before(String(to), String(from));
    if (state.broken?.test(String(to))) throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    return rename(from, to);
  });
  return state;
}
/** `broken`: the files that cannot be written from the start on. */
async function fixture(t: TestContext, io: ReturnType<typeof disk>, broken: RegExp | null = null) {
  const directory = await fs.mkdtemp(join(tmpdir(), "observatory-feedback-"));
  const reports = new InsightStorage(directory); await reports.saveSettings(settings);
  await reports.save(saved); await new SuggestionStorage(directory).save([set, { ...set, ...cut }]);
  io.broken = broken;
  const open = async () => { const manager = new InsightManager({ directory, now: () => epoch, findBinary: async () => "/fake/grok" }); await manager.state(); return manager; };
  const opened: InsightManager[] = [], manager = await open(); opened.push(manager);
  t.after(async () => { t.mock.restoreAll(); for (const item of opened) await item.close(); await fs.rm(directory, { recursive: true, force: true }); });
  /** What a restart finds: closes the manager and reads its directory anew. */
  const reopened = async () => { await manager.close(); t.mock.restoreAll(); const fresh = await open(); opened.push(fresh); return fresh; };
  const restarted = async () => { const fresh = await reopened(); return { finding: await stores.finding.read(fresh), suggestion: await stores.suggestion.read(fresh) }; };
  return { directory, manager, reopened, restarted };
}

for (const kind of kinds) {
  const own = stores[kind], otherKind = kind === "finding" ? "suggestion" : "finding", other = stores[otherKind];

  test(`a ${kind} status that cannot be written is refused, and the next read and a restart keep the earlier one`, async t => {
    const io = disk(t), { manager, restarted } = await fixture(t, io);
    io.broken = own.files;
    await assert.rejects(own.mark(manager), NOT_SAVED);
    assert.equal(await own.read(manager), "open");
    // The other store is healthy, so its own save stands.
    await other.mark(manager); assert.equal(await other.read(manager), other.marked);
    // Nothing can be written through shutdown.
    assert.deepEqual(await restarted(), { [kind]: "open", [otherKind]: other.marked });
  });

  test(`a ${kind} status is saved while the other store fails, and one refused before is saved by the next try`, async t => {
    const io = disk(t), { manager, restarted } = await fixture(t, io, other.files);
    await own.mark(manager); assert.equal(await own.read(manager), own.marked);
    assert.match((await manager.state()).persistenceError ?? "", /暂时无法保存/, "the other store did fail in that save");
    await assert.rejects(other.mark(manager), NOT_SAVED);
    io.broken = null; await other.mark(manager);
    assert.equal((await manager.state()).persistenceError, null);
    assert.deepEqual(await restarted(), { [kind]: own.marked, [otherKind]: other.marked });
  });

  test(`a refused ${kind} status and the next try leave the time it was written, also for one saved before that was recorded`, async t => {
    const io = disk(t), { manager, reopened } = await fixture(t, io);
    assert.equal(await own.written(manager), at);
    io.broken = own.files;
    await assert.rejects(own.mark(manager), NOT_SAVED); await assert.rejects(own.mark(manager), NOT_SAVED);
    assert.equal(await own.written(manager), at);
    io.broken = null; await own.mark(manager);
    assert.equal(await own.written(manager), at); assert.equal(await own.written(await reopened()), at);
  });

  test(`a ${kind} status shows only once it is on disk, and a later save that gets through does not turn its failure into a success`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const io = disk(t), { manager, restarted } = await fixture(t, io), reached = deferred(), gate = deferred(), back = deferred(); let held = false;
    io.before = async (to, from) => {
      if (!own.file.test(to)) return;
      if (held) { if (own.status(await fs.readFile(from, "utf8")) === "open") back.resolve(); return; }
      held = true; reached.resolve(); await gate.promise; throw new Error("stalled, then failed");
    };
    const answer = assert.rejects(own.mark(manager), NOT_SAVED);
    await reached.promise;
    assert.equal(await own.read(manager), "open", "not shown while it is being written");
    // A counter save comes due meanwhile. It is queued behind the failing write, and succeeds.
    manager.turnStarted("a"); t.mock.timers.tick(30_000);
    gate.resolve(); await answer;
    assert.equal(await own.read(manager), "open");
    // That save had the refused status, so the earlier one is written back at once, not only at shutdown.
    t.mock.timers.tick(200); await back.promise;
    assert.equal((await restarted())[kind], "open");
  });

  test(`a save queued while a ${kind} status is being written does not put the earlier one back`, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const io = disk(t), { manager, restarted } = await fixture(t, io), reached = deferred(), gate = deferred(), written: string[] = [];
    io.before = async (to, from) => { if (!own.file.test(to)) return; written.push(own.status(await fs.readFile(from, "utf8"))); if (written.length === 1) { reached.resolve(); await gate.promise; } };
    const answer = own.mark(manager);
    await reached.promise; manager.turnStarted("a"); t.mock.timers.tick(30_000); gate.resolve(); await answer;
    assert.equal((await restarted())[kind], own.marked);
    assert.deepEqual([...new Set(written)], [own.marked], "every write since has the new status");
  });

  test(`closing while a ${kind} status is being written saves what its sender was told`, async t => {
    const io = disk(t), { manager, restarted } = await fixture(t, io), reached = deferred(), gate = deferred(); let held = false;
    io.before = async to => { if (!own.file.test(to) || held) return; held = true; reached.resolve(); await gate.promise; throw new Error("stalled, then failed"); };
    const answer = assert.rejects(own.mark(manager), NOT_SAVED);
    await reached.promise; const restart = restarted(); gate.resolve(); await answer;
    assert.equal((await restart)[kind], "open");
  });
}

test("statuses sent at once are saved one after the other: a refused one leaves the last that was saved", async t => {
  const io = disk(t), { manager, restarted } = await fixture(t, io); let writes = 0;
  io.before = async to => { if (/insight-reports/.test(to) && ++writes !== 2) throw new Error("only the second write gets through"); };
  const answers = await Promise.allSettled([stores.finding.mark(manager, "resolved"), stores.finding.mark(manager, "false_positive"), stores.finding.mark(manager, "resolved")]);
  assert.deepEqual(answers.map(answer => answer.status), ["rejected", "fulfilled", "rejected"]);
  assert.equal(await stores.finding.read(manager), "false_positive");
  assert.equal((await restarted()).finding, "false_positive");
});

test("statuses sent at once for two findings of a report are both kept", async t => {
  const { manager, restarted } = await fixture(t, disk(t)), statuses = async () => Object.entries((await manager.report("job")).job?.findingFeedback ?? {}).map(([id, value]) => `${id} ${value.status}`).sort();
  await Promise.all([manager.feedback("job", "f1", "resolved"), manager.feedback("job", "f2", "false_positive")]);
  assert.deepEqual(await statuses(), ["f1 resolved", "f2 false_positive"]);
  assert.equal((await restarted()).finding, "resolved");
});

test("a report file replaced before its index failed does not keep the refused status", async t => {
  const io = disk(t), { directory, manager, restarted } = await fixture(t, io);
  const onDisk = async () => { const folder = join(directory, "insight-reports"), [name] = await fs.readdir(folder); return stores.finding.status(await fs.readFile(join(folder, name!), "utf8")); };
  io.broken = /insight-index/;
  await assert.rejects(stores.finding.mark(manager), NOT_SAVED); assert.equal(await onDisk(), "resolved", "half written");
  assert.equal(await stores.finding.read(manager), "open");
  assert.equal((await restarted()).finding, "open"); assert.equal(await onDisk(), "open");
});

test("each save answers for its own write, and the next one that succeeds clears the error but not what a start could not read", async t => {
  const io = disk(t), directory = await fs.mkdtemp(join(tmpdir(), "observatory-feedback-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const changed = { ...saved, jobs: [{ ...job, stage: "已更新" }] }, reports = new InsightStorage(directory), suggestions = new SuggestionStorage(directory);
  for (const [store, save] of [[reports, (next: boolean) => reports.save(next ? changed : saved)], [suggestions, (next: boolean) => suggestions.save(next ? [{ ...set, stage: "已更新" }] : [set])]] as const) {
    io.broken = /insight-/; assert.equal(await save(false), false); assert.match(store.error ?? "", /暂时无法保存/);
    io.broken = null; assert.equal(await save(false), true); assert.equal(store.error, null);
    // Queued together: the first fails, the second gets through.
    let writes = 0; io.before = async () => { if (!writes++) throw new Error("the first write fails"); };
    assert.deepEqual(await Promise.all([save(true), save(true)]), [false, true]); assert.equal(store.error, null);
    io.before = async () => {};
    // Back to what is on disk: there is nothing to write, and nothing left unsaved.
    io.broken = /insight-/; assert.equal(await save(false), false); assert.match(store.error ?? "", /暂时无法保存/);
    assert.equal(await save(true), true); assert.equal(store.error, null);
  }
  // Settings have a file, and an error, of their own.
  io.broken = /insight-settings/; await reports.saveSettings(settings); assert.match(reports.error ?? "", /分析设置暂时无法保存/);
  assert.equal(await reports.save(saved), true); assert.match(reports.error ?? "", /分析设置暂时无法保存/);
  io.broken = null; await reports.saveSettings(settings); assert.equal(reports.error, null);
  // Left-over files that cannot be listed are not a failed save.
  const readdir = t.mock.method(fs, "readdir", async () => { throw new Error("unreadable folder"); });
  assert.equal(await reports.save(changed), true); assert.equal(reports.error, null); readdir.mock.restore();
  await fs.writeFile(join(directory, "insight-index.json"), "{broken"); await fs.writeFile(join(directory, "insight-suggestions.json"), "{broken");
  const again = new InsightStorage(directory), suggestionsAgain = new SuggestionStorage(directory); await again.load(settings); await suggestionsAgain.load();
  assert.equal(await again.save(saved), true); assert.match(again.error ?? "", /分析索引无法恢复/);
  assert.equal(await suggestionsAgain.save([set]), true); assert.match(suggestionsAgain.error ?? "", /建议记录无法恢复/);
});
