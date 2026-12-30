import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkReflection, insightJobSchema, type InsightSettings } from "../shared/insights";
import { InsightStorage } from "../server/insight-storage";
import { registerInsights } from "../server/insights";
import { pluginHost } from "./caller-host";
import { fetchTrajectory } from "../server/trajectory";
import { buildAnalysisRequest } from "../server/insight-analysis";
import { excerptText } from "../shared/evidence";
import type { PaseoApi } from "../server/paseo-types";
import { reviewReflection } from "../server/reflect-review";

const goal = { type: "user_message", text: "Check the package. Do not deploy." };
const shell = (command: string, exitCode: number, output: string) => ({
  type: "tool_call", name: "shell", status: exitCode ? "failed" : "completed",
  detail: { type: "shell", command, cwd: "/work", output, exitCode },
});
const failure = shell("check package", 1, "missing manifest");
const advice = "If the manifest is still missing, ask for the release manifest.";
const agent = { id: "main", title: "Package", provider: "example", status: "running", activeTurn: { turnId: "T" },
  waitingOn: 0, pendingPermissions: [] };
function host(items: object[], overrides = {}, page = {}) {
  const snapshot = { ...agent, ...overrides };
  return { agents: { ref(id: string) {
    assert.equal(id, "main");
    return { refresh: async () => ({ agent: snapshot }), timeline: { refetch: async () => ({
      epoch: "E", entries: items.map((item, index) => ({ seq: index + 1, turnId: "T", item: { callId: String(index), ...item }, ...(item as { row?: object }).row })), ...page,
    }) } };
  } } } as unknown as PaseoApi;
}

async function report(items: object[] = [goal, failure]) {
  const t = await fetchTrajectory(host(items), "main", { reflect: true });
  const cited = t.rows.slice(0, 2);
  return insightJobSchema.parse({
    id: "report", agentId: "main", agentTitle: agent.title, projectName: "P", model: "review", effort: "low",
    reviewer: { provider: "codex", model: "review", thinkingOptionId: "low", workspaceId: "blank", account: "Fixture" },
    status: "completed", trigger: "manual", stage: "", eligibility: null, coverage: null, error: null, usage: null,
    createdAt: t.capturedAt, updatedAt: t.capturedAt, source: { epoch: "E", endSeq: items.length, capturedAt: t.capturedAt,
      lastTurnId: null, state: t.reflection!.state, userTurns: 1, observedTurnCounter: 1 },
    report: { summary: "Release manifest missing", findings: [], strengths: [], nextActions: [], limitations: [], confidence: "high",
      health: "blocked", reflection: { verdict: "BLOCKED", nextAction: "human", objective: goal.text, facts: "Check failed",
        evidence: cited.map(row => row.ref), suggestedSteer: advice, instructions: t.reflection!.instructions } },
    evidence: cited.map(row => ({ ...row, text: excerptText(row.text, 2000).text })),
  });
}

test("preview re-reads the original target and releases exactly the reviewed advice for a live, unchanged failure", async () => {
  const job = await report();
  const check = await reviewReflection(host([goal, failure]), job);
  assert.equal(check.status, "current");
  assert.equal(check.suggestion, advice);
  assert.equal(check.agentId, "main");
  assert.equal(check.activeTurnId, "T");
  assert.equal(check.endSeq, 2);
});

test("an ended, different or unidentifiable turn cannot authorize an old suggestion even when the timeline is unchanged", async () => {
  const job = await report();
  for (const [change, reason] of [
    [{ status: "idle", activeTurn: null }, "ended"], [{ archivedAt: new Date().toISOString() }, "ended"],
    [{ activeTurn: { turnId: "new" } }, "turn"], [{ activeTurn: null }, "missing"],
    [{ status: undefined }, "missing"], [{ pendingPermissions: undefined }, "missing"], [{ waitingOn: undefined }, "missing"],
  ] as const) {
    const check = await reviewReflection(host([goal, failure], change), job);
    assert.equal(check.suggestion, null);
    assert.equal(check.reason, reason);
  }
  job.source!.state!.activeTurnId = null;
  assert.equal((await reviewReflection(host([goal, failure]), job)).suggestion, null);
});

test("a changed goal is stale, and a gap, truncated goal or unavailable citation cannot be re-approved by matching IDs", async () => {
  const job = await report();
  for (const updated of [[{ ...goal, text: "Do something else" }, failure], [goal, failure, goal]]) {
    const check = await reviewReflection(host(updated), job);
    assert.ok(check.status === "stale" && check.reason === "goal");
    assert.equal(check.suggestion, null);
  }
  for (const page of [{ epoch: "E2" }, { gap: true }, { hasNewer: true }, { reset: true }, { truncated: true }])
    assert.equal((await reviewReflection(host([goal, failure], {}, page), job)).status, "uncertain");
  for (const changes of [[], [goal], [goal, shell("check package", 0, "ok")], [goal, { ...failure, name: "other" }]]) {
    assert.equal((await reviewReflection(host(changes), job)).suggestion, null);
  }
  job.evidence!.pop();
  assert.equal((await reviewReflection(host([goal, failure]), job)).status, "uncertain");
});

test("a prompt of any length passes the recheck while it is unchanged, and a change anywhere in it is a changed goal", async () => {
  // Cuts happen at 6000 characters when read, at 3000 for the report, and at 1300 for the request when escaping makes it long.
  for (const text of ["x".repeat(3500), "y".repeat(7000), "z".repeat(40_000), "<".repeat(3600)]) {
    const long = { ...goal, text: `Release 4.\n${text}\nDo not deploy.` }, items = [long, failure];
    const job = await report(items);
    const request = buildAnalysisRequest(await fetchTrajectory(host(items), "main", { reflect: true }), undefined, { reflect: true });
    job.report!.reflection!.instructions = request.reviewInstructions;
    assert.equal(request.reviewInstructions![0].truncated, true, "the report says that it holds an excerpt");
    const check = await reviewReflection(host(items), insightJobSchema.parse(JSON.parse(JSON.stringify(job))));
    assert.equal(check.status, "current", `${text.length} characters`);
    assert.equal(check.suggestion, advice);
    for (const changed of [`${text.slice(0, text.length / 2)}!${text.slice(text.length / 2 + 1)}`, `${text}!`]) {
      const next = await reviewReflection(host([{ ...long, text: long.text.replace(text, changed) }, failure]), job);
      assert.ok(next.status === "stale" && next.reason === "goal", `${text.length} characters, changed`);
      assert.equal(next.suggestion, null);
    }
    const line = await reviewReflection(host([{ ...long, text: long.text.replaceAll("\n", "\r\n") }, failure]), job);
    assert.equal(line.status, "current", "line endings are no change");
  }
  const job = await report([{ ...goal, text: "x".repeat(9000) }, failure]);
  delete job.report!.reflection!.instructions![0].summaryHash;
  assert.equal((await reviewReflection(host([{ ...goal, text: "x".repeat(9000) }, failure]), job)).suggestion, null, "without a fingerprint nothing tells");
});

test("a session that goes on keeps the advice, marked as moved on, with the new steps counted and the first one named", async () => {
  const message = { type: "assistant_message", text: "Looking at a different manifest." }, long = shell("list everything", 0, "line\n".repeat(20_000));
  for (const [verdict, nextAction] of [["STUCK", "suggest"], ["OFF_TRACK", "suggest"], ["BLOCKED", "human"]] as const) {
    const job = await report();
    Object.assign(job.report!.reflection!, { verdict, nextAction });
    for (const steps of [[message], [long], [message, long, shell("other", 1, "no")], [{ ...long, status: "running" }],
      [{ type: "tool_call", name: "agent_message", status: "completed", detail: { type: "plain_text", text: "Done here." } }], [{ ...message, row: { turnId: undefined } }]]) {
      const check = checkReflection.output.parse(await reviewReflection(host([goal, failure, ...steps]), job));
      assert.ok(check.status === "moved", `${verdict}: ${JSON.stringify(check)}`);
      assert.equal(check.suggestion, advice);
      assert.equal(check.newSteps, steps.length);
      assert.equal(check.waitChanged, false);
      assert.equal(check.evidenceRef, "main:E:3-3");
    }
  }
});

test("a changed wait or approval state is said beside the advice, with or without new steps", async () => {
  const job = await report();
  for (const change of [{ pendingPermissions: [{}] }, { waitingOn: 1 }]) {
    const check = await reviewReflection(host([goal, failure], change), job);
    assert.ok(check.status === "moved" && check.waitChanged);
    assert.deepEqual([check.newSteps, check.evidenceRef, check.suggestion], [0, null, advice]);
    const both = await reviewReflection(host([goal, failure, { type: "assistant_message", text: "Waiting." }], change), job);
    assert.ok(both.status === "moved" && both.waitChanged && both.newSteps === 1);
  }
});

test("long new output hides neither a changed goal nor a recovery nor the end of the turn", async () => {
  const job = await report(), long = shell("list everything", 0, "line\n".repeat(20_000));
  const recovered = await reviewReflection(host([goal, failure, long, shell("check package", 0, "found")]), job);
  assert.ok(recovered.status === "stale" && recovered.reason === "recovered");
  const told = await reviewReflection(host([goal, failure, long, { ...goal, text: "Something else" }]), job);
  assert.ok(told.status === "stale" && told.reason === "goal");
  const ended = await reviewReflection(host([goal, failure, long], { status: "idle", activeTurn: null }), job);
  assert.ok(ended.status === "stale" && ended.reason === "ended");
});

test("a call cited while it still ran is new activity once it says more or ends, not lost evidence", async () => {
  const running = { ...shell("npm test", 0, "1 of 90"), status: "running", callId: "tests", detail: { type: "shell", command: "npm test", cwd: "/work", output: "1 of 90" } };
  const items = [goal, failure, running], job = await report(items);
  const cite = (await fetchTrajectory(host(items), "main", { reflect: true })).rows[2];
  job.report!.reflection!.evidence.push(cite.ref);
  job.evidence!.push({ ...cite, text: cite.text.slice(0, 2000), unfinished: true });
  assert.equal((await reviewReflection(host(items), job)).status, "current");
  const later = (item: object) => host([...items, { ...item, callId: "tests" }]);
  for (const next of [{ ...running, detail: { ...running.detail, output: "40 of 90" } }, shell("npm test", 0, "90 of 90"), shell("npm test", 1, "3 failed")]) {
    const check = await reviewReflection(later(next), job);
    assert.ok(check.status === "moved" && check.newSteps === 1, JSON.stringify(check));
    assert.equal(check.evidenceRef, "main:E:3-4");
  }
  // It failed after it was cited, and the same call worked later.
  const fixed = await reviewReflection(host([...items, { ...shell("npm test", 1, "3 failed"), callId: "tests" }, shell("npm test", 0, "ok")]), job);
  assert.ok(fixed.status === "stale" && fixed.reason === "recovered");
  // A call that had ended when it was cited does not change afterwards.
  delete job.evidence!.at(-1)!.unfinished;
  assert.equal((await reviewReflection(later(shell("npm test", 0, "90 of 90")), job)).suggestion, null);
});

test("on Claude Code, which records neither exit codes nor folders, the failed call working again withholds the advice too", async () => {
  const bash = (command: string, status: string) => ({ type: "tool_call", name: "Bash", status, detail: { type: "shell", command },
    error: status === "failed" ? { type: "tool_result", content: "Exit code 1\nmissing manifest" } : null });
  const items = [goal, bash("npm test", "failed")], job = await report(items);
  const again = await reviewReflection(host([...items, { type: "assistant_message", text: "Fixed it." }, bash("npm test", "completed")]), job);
  assert.ok(again.status === "uncertain" && again.reason === "succeeded");
  assert.deepEqual([again.suggestion, again.evidenceRef], [null, "main:E:4-4"]);
  for (const other of [bash("npm test -- --watch", "completed"), bash("npm test", "failed"), bash("npm test", "running"), bash("npm test", "canceled")])
    assert.equal((await reviewReflection(host([...items, other]), job)).status, "moved", JSON.stringify(other));
});

test("any kind of call that failed and works now retires the advice, not only commands and reads", async () => {
  const mcp = (input: object, status: string) => ({ type: "tool_call", name: "tickets.get", status, detail: { type: "unknown", input, output: status } });
  const edit = (newString: string, status: string) => ({ type: "tool_call", name: "Edit", status, detail: { type: "edit", filePath: "/work/a.ts", oldString: "a", newString } });
  const fetch = (url: string, status: string) => ({ type: "tool_call", name: "WebFetch", status, detail: { type: "fetch", url } });
  const long = (end: string, status: string) => ({ ...shell(`cat <<'E'\n${"x".repeat(3000)}\nE\n${end}`, status === "failed" ? 1 : 0, status) });
  const token = (value: string, status: string) => shell(`curl -H 'Authorization: Bearer ${value.repeat(12)}' https://example.test`, status === "failed" ? 1 : 0, status);
  for (const [bad, good, other] of [[mcp({ id: 1 }, "failed"), mcp({ id: 1 }, "completed"), mcp({ id: 2 }, "completed")], [edit("b", "failed"), edit("b", "completed"), edit("c", "completed")],
    [fetch("https://a.test", "failed"), fetch("https://a.test", "completed"), fetch("https://b.test", "completed")], [long("one", "failed"), long("one", "completed"), long("two", "completed")],
    // Masked alike, but another secret is another call.
    [token("ab1", "failed"), token("ab1", "completed"), token("cd2", "completed")]]) {
    const items = [goal, bad], job = await report(items);
    assert.doesNotMatch(JSON.stringify(job), /ab1ab1|cd2cd2/);
    const recovered = await reviewReflection(host([...items, good]), job);
    assert.ok(recovered.status === "stale" && recovered.reason === "recovered", JSON.stringify(good).slice(0, 200));
    assert.equal((await reviewReflection(host([...items, other]), job)).status, "moved", JSON.stringify(other).slice(0, 200));
  }
});

test("a goal given in an earlier turn holds in a turn that a schedule or another agent started", async () => {
  const earlier = { row: { turnId: "earlier" } };
  const items = [{ ...goal, ...earlier }, { ...failure, ...earlier }, { type: "tool_call", name: "heartbeat", status: "completed", callId: "paseo-system:1", detail: { type: "plain_text", text: "Go on." } }, failure];
  const job = await report(items);
  assert.equal((await reviewReflection(host(items), job)).status, "current");
  const recovered = await reviewReflection(host([...items, shell("check package", 0, "found")]), job);
  assert.ok(recovered.status === "stale" && recovered.reason === "recovered");
});

test("the same failed operation succeeding within the same turn retires the advice, including after other activity", async () => {
  const job = await report();
  const check = await reviewReflection(host([goal, failure, { type: "assistant_message", text: "Checking again" },
    shell("check package", 0, "found"), shell("build", 0, "ok")]), job);
  assert.ok(check.status === "stale" && check.reason === "recovered");
  assert.equal(check.evidenceRef, "main:E:4-4");
  assert.equal(check.suggestion, null);
  const different = await reviewReflection(host([goal, failure, shell("check different", 0, "ok")]), job);
  assert.equal(different.status, "moved");
});

test("unrelated progress is not a cursor veto, while relevant or ambiguous new information is pointed out", async () => {
  const missing = { type: "tool_call", name: "read", status: "failed", detail: { type: "read", filePath: "/work/release/manifest.json" } };
  const read = (filePath: string) => ({ ...missing, status: "completed", detail: { type: "read", filePath, content: "ok" } });
  const job = await report([goal, missing]);
  const later = await reviewReflection(host([goal, missing, read("docs/design.txt"), { type: "notification" }]), job);
  assert.equal(later.status, "current");
  assert.equal(later.endSeq, 4);
  assert.equal(later.suggestion, advice);
  for (const other of [read("backup/manifest.json"), { type: "assistant_message", text: "I found an alternative." },
    { type: "tool_call", name: "edit", status: "completed" }, { ...read("docs/design.txt"), status: "running" }])
    assert.equal((await reviewReflection(host([goal, missing, other]), job)).status, "moved");
  const retry = await reviewReflection(host([goal, missing, read("docs/design.txt"), missing]), job);
  assert.equal(retry.status, "current");
  assert.equal((await reviewReflection(host([goal, failure, failure]), await report())).status, "current");
  const changedFailure = await reviewReflection(host([goal, failure, shell("check package", 1, "different failure")]), await report());
  assert.equal(changedFailure.status, "moved");
});

test("missing state, a lost connection and a timeout release no advice or internal errors", async () => {
  const job = await report();
  const unavailable = [
    { refresh: async () => { throw Error("secret-from-client"); } },
    { refresh: async () => null },
    { refresh: async () => ({ agent }), timeline: { refetch: () => new Promise(() => {}) } },
  ];
  for (const handle of unavailable) {
    const api = { agents: { ref: () => handle } } as unknown as PaseoApi;
    const result = await reviewReflection(api, job, 30);
    assert.ok(result.status === "uncertain" && result.reason === "unavailable");
    assert.equal(result.suggestion, null);
    assert.doesNotMatch(JSON.stringify(result), /secret-from-client/);
  }
});

test("only actionable, manually requested reflections tied to the original agent are eligible", async () => {
  const job = await report(), live = host([goal, failure]);
  const advice = job.report!.reflection!;
  for (const change of [{ status: "failed" }, { reviewer: undefined }, { trigger: "auto" }, { report: { ...job.report,
    reflection: { ...advice, nextAction: "observe" } } }, { report: { ...job.report, reflection: { ...advice, verdict: "HEALTHY" } } }]) {
    const changed = insightJobSchema.parse({ ...job, ...change });
    assert.equal((await reviewReflection(live, changed)).suggestion, null);
  }
  assert.equal((await reviewReflection(host([goal, failure], { id: "another" }), job)).suggestion, null);
});

test("a turn which changes during timeline pagination cannot be approved from the first snapshot", async () => {
  const job = await report();
  const live = host([goal, failure]);
  const handle = live.agents.ref("main");
  let read = false;
  const fetch = handle.timeline.refetch.bind(handle.timeline);
  handle.timeline.refetch = async options => { read = true; return fetch(options); };
  const original = handle.refresh.bind(handle);
  handle.refresh = async () => read ? host([goal, failure], { activeTurn: { turnId: "next" } }).agents.ref("main").refresh() : original();
  live.agents.ref = () => handle;
  const check = await reviewReflection(live, job);
  assert.ok(check.status === "stale" && check.reason === "turn");
  assert.equal(check.suggestion, null);
});

test("the public check accepts IDs only, reads through the caller and never drives Main or creates another session", async () => {
  const folder = await mkdtemp(join(tmpdir(), "observatory-recheck-"));
  const job = await report(), input = { agentId: job.agentId, jobId: job.id };
  assert.equal(checkReflection.input.safeParse({ ...input, message: "injected" }).success, false);
  const storage = new InsightStorage(folder);
  const settings: InsightSettings = { autoEnabled: false, minTurns: 3, minTools: 3, cooldownHours: 6, runner: { kind: "auto" } };
  await storage.saveSettings(settings);
  await storage.save({ settings, jobs: [job], cooldowns: {}, activity: {}, revision: 1 });
  await storage.close();
  const plugin = pluginHost({} as PaseoApi);
  const close = registerInsights(plugin.server, { directory: folder, findBinary: async () => null });
  try {
    const used: string[] = [];
    const call = async (client: PaseoApi) => checkReflection.output.parse(await plugin.call(checkReflection, input, client, { used }));
    assert.equal((await call(host([goal, failure]))).suggestion, advice);
    assert.equal((await call(host([goal, failure, shell("check package", 0, "ok")]))).status, "stale");
    assert.equal((await call(host([goal, failure], { status: "idle", activeTurn: null }))).suggestion, null);
    assert.equal((await call({} as PaseoApi)).status, "uncertain");
    await assert.rejects(plugin.call(checkReflection, { ...input, agentId: "other" }, host([goal, failure])));
    await assert.rejects(plugin.call(checkReflection, { ...input, jobId: "absent" }, host([goal, failure])));
    assert.deepEqual([...new Set(used)].sort(), ["agents.ref(main).refresh", "agents.ref(main).timeline.refetch"]);
  } finally { await close(); await rm(folder, { recursive: true, force: true }); }
});

test("a cited wait completing does not hide a confirmed recovery from a second tool", async () => {
  const waiting = { ...shell("sleep 30", 0, ""), status: "running", callId: "hold" };
  const items = [goal, failure, waiting];
  const job = await report(items);
  const wait = (await fetchTrajectory(host(items), "main", { reflect: true })).rows[2];
  job.evidence!.push(wait);
  job.report!.reflection!.evidence.push(wait.ref);
  const check = await reviewReflection(host([...items, { ...waiting, status: "completed" }, shell("check package", 0, "ok")]), job);
  assert.ok(check.status === "stale" && check.reason === "recovered");
  assert.equal(check.evidenceRef, "main:E:5-5");
  assert.equal(check.suggestion, null);
});

test("agent updates, missing approval state or inconsistent timeline cursors require a fresh diagnosis", async () => {
  const job = await report();
  const update = { type: "user_message", agentMessage: { senderAgentId: "other" }, text: "Resolved by another agent." };
  for (const main of [host([goal, failure, update]), host([goal, failure], {}, { endCursor: { epoch: "other", seq: 2 } }),
    host([goal, failure], {}, { endCursor: { epoch: "E", seq: 1 } })])
    assert.equal((await reviewReflection(main, job)).suggestion, null);
  job.source!.state!.pendingPermissions = null;
  assert.equal((await reviewReflection(host([goal, failure], { pendingPermissions: undefined }), job)).suggestion, null);
});

test("the target label is refreshed along with its stable ID", async () => {
  const check = await reviewReflection(host([goal, failure], { title: "Renamed" }), await report());
  assert.equal(check.agentId, "main");
  assert.equal(check.agentTitle, "Renamed");
});

test("no output needs a complete excerpt, neither unrelated old nor new", async () => {
  const longOutput = shell("unrelated", 0, "x".repeat(8000));
  const job = await report([goal, failure, longOutput]);
  assert.equal((await reviewReflection(host([goal, failure, longOutput]), job)).status, "current");
  assert.equal((await reviewReflection(host([goal, failure, longOutput]), await report())).status, "moved");
  const tail = host([goal, failure], {}, { hasOlder: true });
  const handle = tail.agents.ref("main"), read = handle.timeline.refetch.bind(handle.timeline);
  let count = 0;
  handle.timeline.refetch = async options => { count++; return read(options); };
  tail.agents.ref = () => handle;
  assert.equal((await reviewReflection(tail, await report())).status, "current");
  assert.equal(count, 1);
});

test("a newer prompt outside the visible timeline or a changed earlier constraint cannot be assumed irrelevant", async () => {
  const job = await report();
  const newer = new Date(Date.parse(job.source!.capturedAt) + 1).toISOString();
  assert.equal((await reviewReflection(host([goal, failure], { lastUserMessageAt: newer }), job)).suggestion, null);
  const constraints = job.report!.reflection!.instructions!;
  constraints.unshift({ ref: "main:E:0-0", text: "Never deploy", truncated: false });
  assert.equal((await reviewReflection(host([goal, failure]), job)).suggestion, null);
});

test("a success already visible after a cited failure also retires the old premise", async () => {
  const items = [goal, failure, shell("check package", 0, "found")];
  const result = await reviewReflection(host(items), await report(items));
  assert.ok(result.status === "stale" && result.reason === "recovered");
  assert.equal(result.suggestion, null);
});

test("inconsistent command status and exit data cannot prove a read succeeded", async () => {
  const read = (filePath: string, status: string) => ({ type: "tool_call", name: "read", status,
    detail: { type: "read", filePath, exitCode: 1 } });
  const missing = read("release/manifest.json", "failed"), job = await report([goal, missing]);
  for (const path of ["release/manifest.json", "docs/background.md"]) {
    const check = await reviewReflection(host([goal, missing, read(path, "completed")]), job);
    assert.equal(check.status, "moved");
    assert.equal(check.evidenceRef, "main:E:3-3");
  }
});

test("an identical retry cannot erase intervening evidence that may change the diagnosis", async () => {
  const job = await report();
  for (const progress of [
    { type: "assistant_message", text: "Found a newer release in a different manifest." },
    shell("check alternate manifest", 0, "release=4"),
    { type: "tool_call", name: "edit", status: "completed", detail: { type: "edit", filePath: "manifest.json" } },
    shell("check package", 1, "different reason"),
  ]) {
    const check = await reviewReflection(host([goal, failure, progress, failure]), job);
    assert.ok(check.status === "moved" && check.newSteps === 2);
    assert.equal(check.evidenceRef, "main:E:3-3");
  }
});

test("prompt-sized excerpts match by source, and legacy excerpts still require an exact check", async () => {
  const long = shell("check package", 1, "x".repeat(2400));
  const job = await report([goal, long]);
  assert.equal((await reviewReflection(host([goal, long]), job)).status, "current");
  const saved = job.evidence![1];
  const history = Array.from({ length: 70 }, () => shell("list", 0, "ok"));
  const live = host([goal, long, ...history]);
  const trajectory = await fetchTrajectory(live, "main", { reflect: true });
  const request = buildAnalysisRequest(trajectory, undefined, { reflect: true });
  const excerpt = request.evidence.find(row => row.ref === saved.ref)!;
  assert.ok(excerpt.text.length < 1000);
  const busy = await report([goal, long, ...history]);
  busy.evidence![1].text = excerpt.text;
  assert.equal((await reviewReflection(live, busy)).status, "current");
  const changed = shell("check package", 1, long.detail.output.slice(0, -1) + "y");
  assert.equal((await reviewReflection(host([goal, changed]), job)).status, "uncertain");
  delete saved.summaryHash;
  assert.equal((await reviewReflection(host([goal, long]), job)).status, "uncertain");
  const legacy = await report();
  delete legacy.evidence![1].summaryHash;
  assert.equal((await reviewReflection(host([goal, failure]), legacy)).status, "current");
  legacy.evidence![1].text += "tampered";
  assert.equal((await reviewReflection(host([goal, failure]), legacy)).status, "uncertain");
});

test("the same shell command requires the same known working directory to establish recovery or a repeat", async () => {
  const at = (item: typeof failure, cwd?: string) => ({ ...item, detail: { ...item.detail, cwd } });
  const success = shell("check package", 0, "ok");
  const job = await report();
  for (const cwd of ["/other", "", undefined, "."]) {
    const check = await reviewReflection(host([goal, failure, at(success, cwd)]), job);
    // In a folder known to be another one it is another check. In an unknown one it may be the same.
    if (cwd === "/other") assert.equal(check.status, "moved");
    else assert.ok(check.status === "uncertain" && check.reason === "succeeded" && check.suggestion === null);
    assert.equal((await reviewReflection(host([goal, failure, at(failure, cwd)]), job)).status, "moved", "no proof of an identical retry");
  }
  const unknown = at(failure);
  const live = host([goal, unknown, at(success)], { cwd: "/work" });
  assert.equal((await reviewReflection(live, await report([goal, unknown]))).status, "uncertain");
  const moved = host([goal, at(failure, "/other"), at(success, "/other")]);
  assert.equal((await reviewReflection(moved, job)).status, "uncertain");
  const same = await reviewReflection(host([goal, failure, success]), job);
  assert.ok(same.status === "stale" && same.reason === "recovered");
});

test("a relative file alone cannot establish the same read in an unknown directory", async () => {
  const read = (filePath: string, status: string) => ({ type: "tool_call", name: "read", status, detail: { type: "read", filePath } });
  for (const path of ["manifest.json", "/release/manifest.json"]) {
    const items = [goal, read(path, "failed")];
    const check = await reviewReflection(host([...items, read(path, "completed")]), await report(items));
    if (path.startsWith("/")) assert.ok(check.status === "stale" && check.reason === "recovered");
    else assert.equal(check.status, "uncertain");
  }
});

test("a full instruction stays authoritative when a busy window shortens its timeline row", async () => {
  const task = { ...goal, text: "Check manifest. " + "Follow published constraints. ".repeat(85) };
  const items = [task, failure, ...Array.from({ length: 165 }, () => shell("probe", 1, "waiting ".repeat(340)))];
  const job = await report(items);
  const live = host(items);
  assert.equal((await reviewReflection(live, job)).status, "current");
  job.report!.reflection!.evidence.shift();
  job.evidence!.shift();
  assert.equal((await reviewReflection(live, job)).status, "current");
  const changed = await reviewReflection(host([{ ...task, text: task.text.replace("manifest", "archive") }, ...items.slice(1)]), job);
  assert.ok(changed.status === "stale" && changed.reason === "goal");
});

test("the latest finished retry of a cited failure decides, on every provider", async () => {
  const bash = (command: string, status: string) => ({ type: "tool_call", name: "Bash", status, detail: { type: "shell", command } });
  const at = (item: ReturnType<typeof shell>, cwd: string) => ({ ...item, detail: { ...item.detail, cwd } });
  const pass = shell("check package", 0, "found"), running = { ...pass, status: "running", detail: { type: "shell", command: "check package", cwd: "/work" } };
  // Codex, which records folders and exit codes, and Claude Code, which records neither and so never proves a recovery.
  for (const [fail, ok, open, stopped, works] of [[failure, pass, running, { ...running, status: "canceled" }, "recovered"],
    [bash("check", "failed"), bash("check", "completed"), bash("check", "running"), bash("check", "canceled"), "succeeded"]] as const) {
    const job = await report([goal, fail]);
    const check = async (...retries: object[]) => reviewReflection(host([goal, fail, ...retries]), job);
    // Failed, works, and is tried once more: a retry that has not finished, or never did, takes nothing back.
    for (const [retries, ref] of [[[ok], "3-3"], [[ok, open], "3-3"], [[ok, stopped], "3-3"], [[ok, fail, ok], "5-5"], [[ok, fail, ok, open], "5-5"]] as const) {
      const withheld = await check(...retries);
      assert.ok("reason" in withheld && withheld.reason === works, `${works}: ${JSON.stringify(withheld)}`);
      assert.deepEqual([withheld.suggestion, withheld.evidenceRef], [null, `main:E:${ref}`]);
    }
    for (const retries of [[ok, fail], [ok, fail, open], [ok, fail, ok, fail]]) {
      const moved = await check(...retries);
      assert.ok(moved.status === "moved" && moved.newSteps === retries.length, `${works}: ${JSON.stringify(moved)}`);
      assert.deepEqual([moved.suggestion, moved.evidenceRef], [advice, "main:E:3-3"]);
    }
    // The reviewer already saw it fail, work and fail again, and cited both failures: nothing is new.
    const items = [goal, fail, ok, fail], seen = await report(items), rows = (await fetchTrajectory(host(items), "main", { reflect: true })).rows;
    seen.report!.reflection!.evidence.push(rows[3].ref); seen.evidence!.push(rows[3]);
    assert.equal((await reviewReflection(host(items), seen)).status, "current");
  }
  // The same command failing in another folder says nothing about this one.
  const elsewhere = await reviewReflection(host([goal, failure, pass, at(failure, "/other")]), await report());
  assert.ok(elsewhere.status === "stale" && elsewhere.reason === "recovered");
});

test("a success followed by the same failure is no longer proof of recovery", async () => {
  const retry = [goal, failure, shell("check package", 0, "found"), failure];
  const job = await report();
  const check = await reviewReflection(host(retry), job);
  assert.ok(check.status === "moved" && check.newSteps === 2);
  assert.deepEqual([check.suggestion, check.evidenceRef], [advice, "main:E:3-3"]);
  const fixed = await reviewReflection(host([...retry, shell("check package", 0, "found")]), job);
  assert.ok(fixed.status === "stale" && fixed.reason === "recovered");
  assert.equal(fixed.evidenceRef, "main:E:5-5");
});
