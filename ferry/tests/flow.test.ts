import { describe, expect, it } from "vitest";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { trackTurn } from "../server/delivery";
import { answerHistory } from "../server/history-tool";
import { settle } from "../server/history";
import { executeMove } from "../server/move";
import { createOperations } from "../server/operations";
import { makePlan } from "../server/plan";
import { describe as describeProviders, preview, retry, start } from "../server/service";
import { stripEnvelopes } from "../shared/envelope";
import { LABEL_CHAIN, ROW_HANDOFF, ROW_MOVED } from "../shared/plugin-id";
import type { StartOutput } from "../shared/rpc";
import { addAgent, assistant, createContext, createFake, createLink, say, shell, SNAPSHOT, switchInside, user, type Fake, type FakeAgent } from "./harness";

let request = 0;
const run = async (fake: Fake, ctx: ReturnType<typeof createContext>, input: { agentId: string; target?: string; message?: string; stopRunning?: boolean; fresh?: boolean }) => {
  const operations = createOperations(ctx.newId);
  let output: StartOutput = await start(fake.paseo, ctx, operations, { requestId: `request-${++request}`, ...input });
  while (output.status === "pending") output = await operations.answer(operations.get(output.opId)!, 25_000);
  return output;
};

function conversation(fake: Fake) {
  const source = addAgent(fake, { id: "agent-a", provider: "claude-main", model: "opus-9", currentModeId: "acceptEdits", thinkingOptionId: "high" });
  say(source, user("Fix the login bug"), assistant("Looking at the auth module."), shell("npm test", "1 failing: login refresh", 1), assistant("The token refresh was missing; fixed it."));
  return source;
}

describe("handoff to a new agent", () => {
  it("creates the agent, shows the row, sends the history, and only then archives the source", async () => {
    const fake = createFake();
    const ctx = createContext(fake);
    conversation(fake);
    const output = await run(fake, ctx, { agentId: "agent-a", target: "codex-team" });
    expect(output.status).toBe("done");
    if (output.status !== "done") return;
    const result = output.result;
    expect(result).toMatchObject({ route: "handoff", to: { provider: "codex-team", model: "gpt-big" }, archivedSource: true, selected: 4, total: 4 });
    const target = fake.agents.get(result.agentId)!;
    expect(fake.creates[0]).toMatchObject({ workspaceId: "ws-1", config: { provider: "codex-team/gpt-big", modeId: "auto", thinkingOptionId: "high" }, title: "Fix the login bug" });
    expect(target.labels?.[LABEL_CHAIN]).toBe(result.chainId);
    // Order: the new agent exists and has its row before the message; the source goes last.
    expect(fake.log.filter((entry) => !entry.startsWith("row"))).toEqual([`create ${result.agentId}`, `send ${result.agentId}`, "archive agent-a"]);
    expect(fake.log.indexOf(`row ${result.agentId} ${ROW_HANDOFF}`)).toBeLessThan(fake.log.indexOf(`send ${result.agentId}`));
    const sent = target.sends[0]!;
    expect(sent.text).toContain("接着上一个 Agent 停下的地方继续");
    expect(sent.attachments?.[0]).toMatchObject({ type: "text", mimeType: "text/plain", contextKind: "chat_history" });
    const envelope = sent.attachments![0]!.text;
    expect(envelope).toContain("Fix the login bug");
    expect(envelope).toContain("$ npm test");
    expect(envelope).toContain(`id="${result.deliveryId}"`);
    expect(envelope).toContain("ferry_read_history");
    // The row says it was sent; the chain file is private.
    const row = target.plugin.find((entry) => entry.kind === ROW_HANDOFF)!;
    expect(row.data).toMatchObject({ route: "handoff", status: "accepted", selected: 4, total: 4 });
    expect(statSync(join(ctx.dir, "chains", `${result.chainId}.json`)).mode & 0o777).toBe(0o600);
  });

  it("refuses a provider that is off, the same provider, or an unknown name, and touches nothing", async () => {
    const fake = createFake();
    const ctx = createContext(fake);
    conversation(fake);
    for (const [target, code] of [
      ["claude", "errors.targetDisabled"],
      ["claude-main", "errors.sameProvider"],
      ["nobody", "errors.unknownTarget"],
    ] as const) {
      const output = await run(fake, ctx, { agentId: "agent-a", target });
      expect(output).toMatchObject({ status: "refused", reason: { code } });
    }
    expect(fake.creates).toEqual([]);
    expect(fake.agents.get("agent-a")!.archivedAt).toBeNull();
  });

  it("starts a new agent on the same provider only when another of its models is named", async () => {
    const fake = createFake();
    const ctx = createContext(fake, { link: createLink(fake) });
    conversation(fake);
    expect(await run(fake, ctx, { agentId: "agent-a", target: "claude-main/opus-9" })).toMatchObject({ status: "refused", reason: { code: "errors.sameProvider" } });
    const output = await run(fake, ctx, { agentId: "agent-a", target: "claude-main/sonnet-9" });
    expect(output).toMatchObject({ status: "done", result: { route: "handoff", to: { provider: "claude-main", model: "sonnet-9" } } });
    if (output.status === "done") expect(output.result.notes.map((note) => note.code)).toEqual(["notes.sameProviderNew"]);
    expect(fake.creates[0]).toMatchObject({ config: { provider: "claude-main/sonnet-9", modeId: "acceptEdits", thinkingOptionId: "high" } });
  });

  it("keeps the thinking level of the source's model when the source never chose one", async () => {
    const fake = createFake();
    const ctx = createContext(fake);
    Object.assign(conversation(fake), { model: "sonnet-9", thinkingOptionId: null });
    const plan = await preview(fake.paseo, ctx, { agentId: "agent-a", target: "codex-team" });
    // sonnet-9 runs at "low" by default; the target's default would be "high".
    expect(plan).toMatchObject({ status: "ok", target: { thinkingId: "low" } });
  });

  it("asks before stopping a running turn, and stops it when told", async () => {
    const fake = createFake();
    const link = createLink(fake);
    const ctx = createContext(fake, { link });
    conversation(fake).status = "running";
    expect(await run(fake, ctx, { agentId: "agent-a", target: "codex-team" })).toMatchObject({ status: "running", reason: { code: "errors.running" } });
    expect(fake.creates).toEqual([]);
    const output = await run(fake, ctx, { agentId: "agent-a", target: "codex-team", stopRunning: true });
    expect(output.status).toBe("done");
    expect(link.calls).toContain("cancel agent-a");
  });

  it("stops a running turn before planning, so what it did last goes along", async () => {
    const fake = createFake();
    const link = createLink(fake);
    const ctx = createContext(fake, { link });
    const source = conversation(fake);
    source.status = "running";
    const cancel = link.cancelAgent;
    link.cancelAgent = async (agentId) => {
      say(source, assistant("Stopped halfway through the migration."));
      return cancel(agentId);
    };
    const output = await run(fake, ctx, { agentId: "agent-a", target: "codex-team", stopRunning: true });
    if (output.status !== "done") throw new Error(`move failed: ${JSON.stringify(output)}`);
    expect(output.result.notes.map((note) => note.code)).toContain("notes.stopped");
    expect(fake.agents.get(output.result.agentId)!.sends[0]!.attachments![0]!.text).toContain("Stopped halfway through the migration.");
  });

  it.each([
    ["nobody", { status: "refused", reason: { code: "errors.unknownTarget" } }],
    ["claude", { status: "refused", reason: { code: "errors.targetDisabled" } }],
    ["claude-main", { status: "refused", reason: { code: "errors.sameProvider" } }],
    [undefined, { status: "choose", reason: { code: "errors.chooseTarget" } }],
  ])("leaves a running turn alone when the move to %s cannot go on", async (target, answer) => {
    const fake = createFake();
    const link = createLink(fake);
    const ctx = createContext(fake, { link });
    const source = conversation(fake);
    source.status = "running";
    expect(await run(fake, ctx, { agentId: "agent-a", ...(target ? { target } : {}), stopRunning: true })).toMatchObject(answer);
    expect([source.status, link.calls, readdirSync(ctx.dir)]).toEqual(["running", [], []]);
  });

  it.each([
    ["the daemon offers no way in", false, { code: "errors.cannotStopHere" }],
    ["the connection fails", true, { code: "errors.cannotStop", params: { error: "no link" } }],
  ])("writes nothing when a running turn cannot be stopped because %s", async (_name, offered, reason) => {
    const fake = createFake();
    const ctx = createContext(fake);
    ctx.canConnect = async () => offered;
    const source = conversation(fake);
    source.status = "running";
    expect(await run(fake, ctx, { agentId: "agent-a", target: "codex-team", stopRunning: true })).toEqual({ status: "refused", reason });
    expect([source.status, readdirSync(ctx.dir)]).toEqual(["running", []]);
  });

  it("reads a mode its provider no longer reports as careful, so the target never gets its default unasked", async () => {
    const fake = createFake();
    const ctx = createContext(fake);
    // The provider is gone from the snapshot (removed or still loading): its "default" mode can only be read by name.
    const source = addAgent(fake, { id: "agent-g", provider: "gone", currentModeId: "default" });
    say(source, user("Fix the login bug"), assistant("Looking at it."));
    const plan = await preview(fake.paseo, ctx, { agentId: "agent-g", target: "codex-team" });
    expect(plan).toMatchObject({ status: "ok", target: { modeId: "auto" } });
    if (plan.status === "ok") expect(plan.warnings.map((warning) => warning.code)).toContain("warnings.modeEscalated");
  });

  it("leaves the source alone when the new agent cannot be created", async () => {
    const fake = createFake();
    const ctx = createContext(fake);
    conversation(fake);
    fake.failCreate.value = true;
    const output = await run(fake, ctx, { agentId: "agent-a", target: "codex-team" });
    expect(output).toMatchObject({ status: "refused", reason: { code: "errors.createFailed" } });
    expect(fake.agents.get("agent-a")!.archivedAt).toBeNull();
    const chain = await ctx.store.read(ctx.store.chainOf("agent-a")!);
    expect(chain!.visits.map((visit) => visit.openedBy)).toEqual(["origin"]);
    expect(chain!.deliveries).toEqual([]);
  });

  it("creates the agent without the thinking level when the provider refuses it in that mode", async () => {
    const fake = createFake();
    const ctx = createContext(fake);
    conversation(fake);
    fake.failThinking.value = true;
    const output = await run(fake, ctx, { agentId: "agent-a", target: "codex-team" });
    expect(output).toMatchObject({ status: "done", result: { route: "handoff", archivedSource: true } });
    if (output.status !== "done") return;
    expect(output.result.notes.map((note) => note.code)).toContain("notes.thinkingRefused");
    expect(fake.creates[0]!.config).toEqual({ provider: "codex-team/gpt-big", modeId: "auto" });
    // A new id for the second try; the chain, the delivery and the agent agree on it.
    const chain = (await ctx.store.read(output.result.chainId))!;
    expect(chain.visits.at(-1)!.agentId).toBe(output.result.agentId);
    expect(chain.deliveries.at(-1)!.targetAgentId).toBe(output.result.agentId);
    expect(fake.agents.get(output.result.agentId)!.sends).toHaveLength(1);
  });

  it("keeps the source when the message does not get through, and says so", async () => {
    const fake = createFake();
    const ctx = createContext(fake);
    conversation(fake);
    fake.failSend.add("id-3");
    fake.failSend.add("id-2");
    fake.failSend.add("id-1");
    const output = await run(fake, ctx, { agentId: "agent-a", target: "codex-team" });
    expect(output.status).toBe("done");
    if (output.status !== "done") return;
    expect(output.result.archivedSource).toBe(false);
    expect(output.result.warnings.map((warning) => warning.code)).toContain("warnings.sendFailed");
    expect(fake.agents.get("agent-a")!.archivedAt).toBeNull();
    const row = fake.agents.get(output.result.agentId)!.plugin.find((entry) => entry.kind === ROW_HANDOFF)!;
    expect(row.data).toMatchObject({ status: "failed" });
  });

  it("keeps the source with a row pointing on, when the setting says keep", async () => {
    const fake = createFake();
    const ctx = createContext(fake, { settings: { afterHandoff: "keep" } });
    conversation(fake);
    const output = await run(fake, ctx, { agentId: "agent-a", target: "acp-alpha" });
    expect(output).toMatchObject({ status: "done", result: { archivedSource: false } });
    expect(fake.agents.get("agent-a")!.plugin.map((row) => row.kind)).toEqual([ROW_MOVED]);
  });

  it("previews without writing anything", async () => {
    const fake = createFake();
    const ctx = createContext(fake);
    conversation(fake);
    const plan = await preview(fake.paseo, ctx, { agentId: "agent-a", target: "codex-team", preview: true });
    expect(plan).toMatchObject({ status: "ok", route: "handoff", target: { model: "gpt-big", modeId: "auto" }, selection: { selected: 4, total: 4 } });
    if (plan.status === "ok") expect(plan.preview).toContain("<ferry-handoff");
    expect(ctx.store.chainOf("agent-a")).toBeNull();
    expect(fake.creates).toEqual([]);
  });
});

describe("switching back", () => {
  it("returns to the earlier agent with only what it missed", async () => {
    const fake = createFake();
    const ctx = createContext(fake);
    conversation(fake);
    const first = await run(fake, ctx, { agentId: "agent-a", target: "codex-team" });
    if (first.status !== "done") throw new Error("first move failed");
    const codex = fake.agents.get(first.result.agentId)!;
    say(codex, assistant("Picked it up; the fix looks right."), user("now add a test"), assistant("Test added in auth.test.ts."));
    const back = await run(fake, ctx, { agentId: codex.id, target: "claude-main" });
    expect(back).toMatchObject({ status: "done", result: { route: "switch-back", agentId: "agent-a", archivedSource: true } });
    const source = fake.agents.get("agent-a")!;
    expect(source.archivedAt).toBeNull();
    const envelope = source.sends[0]!.attachments![0]!.text;
    expect(envelope).toContain('mode="delta"');
    expect(envelope).toContain("now add a test");
    expect(envelope).toContain("Test added in auth.test.ts.");
    expect(envelope).not.toContain("Fix the login bug");
    expect(codex.archivedAt).not.toBeNull();
    // And forward again: the codex agent gets only what happened on the first one since.
    say(source, assistant("Ran the new test: passing."), user("ship it"), assistant("Done."));
    const again = await run(fake, ctx, { agentId: "agent-a", target: "codex-team" });
    expect(again).toMatchObject({ status: "done", result: { route: "switch-back", agentId: codex.id } });
    const second = codex.sends[1]!.attachments![0]!.text;
    expect(second).toContain("ship it");
    expect(second).not.toContain("now add a test");
  });

  it("puts its row above the message when the earlier agent is still open", async () => {
    const fake = createFake();
    const ctx = createContext(fake, { settings: { afterHandoff: "keep" } });
    conversation(fake);
    const first = await run(fake, ctx, { agentId: "agent-a", target: "codex-team" });
    if (first.status !== "done") throw new Error("first move failed");
    fake.log.length = 0;
    await run(fake, ctx, { agentId: first.result.agentId, target: "claude-main" });
    expect(fake.log.filter((entry) => entry.startsWith("row agent-a") || entry === "send agent-a")).toEqual([`row agent-a ${ROW_HANDOFF}`, "send agent-a", `row agent-a ${ROW_HANDOFF}`]);
  });

  it("hands over to a new agent when the earlier one refuses the message, and says so on its row", async () => {
    const fake = createFake();
    const ctx = createContext(fake, { settings: { afterHandoff: "keep" } });
    conversation(fake);
    const first = await run(fake, ctx, { agentId: "agent-a", target: "codex-team" });
    if (first.status !== "done") throw new Error("first move failed");
    fake.failSend.add("agent-a");
    const back = await run(fake, ctx, { agentId: first.result.agentId, target: "claude-main" });
    expect(back).toMatchObject({ status: "done", result: { route: "handoff" } });
    if (back.status === "done") expect(back.result.notes.map((note) => note.code)).toContain("notes.switchBackFailed");
    const row = fake.agents.get("agent-a")!.plugin.find((entry) => entry.kind === ROW_HANDOFF)!;
    expect(row.data).toMatchObject({ route: "switch-back", status: "canceled", deliveryId: null });
  });

  it("gives the new agent after a refused switch-back the settings chosen for a new agent, not the earlier agent's", async () => {
    const fake = createFake();
    const ctx = createContext(fake, { settings: { afterHandoff: "keep" } });
    Object.assign(conversation(fake), { currentModeId: "bypassPermissions" });
    const first = await run(fake, ctx, { agentId: "agent-a", target: "codex-team" });
    if (first.status !== "done") throw new Error("first move failed");
    // The conversation carries on in the target's careful default; going back, the earlier agent refuses the message.
    fake.agents.get(first.result.agentId)!.currentModeId = "auto";
    fake.failSend.add("agent-a");
    expect(await preview(fake.paseo, ctx, { agentId: first.result.agentId, target: "claude-main" })).toMatchObject({ warnings: [{ code: "warnings.keptMode" }] });
    const back = await run(fake, ctx, { agentId: first.result.agentId, target: "claude-main" });
    // The warning about the earlier agent's mode stays with that agent.
    expect(back).toMatchObject({ status: "done", result: { route: "handoff", warnings: [] } });
    expect(fake.creates.at(-1)).toMatchObject({ config: { provider: "claude-main/opus-9", modeId: "acceptEdits" } });
  });

  it("archives the other open agents of a session when it returns to one of them", async () => {
    const fake = createFake();
    const ctx = createContext(fake, { link: createLink(fake), settings: { afterHandoff: "keep" } });
    conversation(fake);
    await run(fake, ctx, { agentId: "agent-a", target: "claude-alt" });
    const toCodex = await run(fake, ctx, { agentId: "imported-1", target: "codex-team" });
    if (toCodex.status !== "done") throw new Error("handoff failed");
    expect(fake.agents.get("imported-1")!.archivedAt).toBeNull();
    const back = await run(fake, ctx, { agentId: toCodex.result.agentId, target: "claude-main" });
    expect(back).toMatchObject({ status: "done", result: { route: "switch-back", agentId: "agent-a" } });
    // imported-1 holds the same session as agent-a: two agents must not write one session file.
    expect(fake.agents.get("imported-1")!.archivedAt).not.toBeNull();
    expect(fake.agents.get("agent-a")!.archivedAt).toBeNull();
  });

  it("leaves an agent of the session open that Paseo has switched to another provider since", async () => {
    const fake = createFake();
    const ctx = createContext(fake, { link: createLink(fake), settings: { afterHandoff: "keep" } });
    conversation(fake);
    await run(fake, ctx, { agentId: "agent-a", target: "claude-alt" });
    const toCodex = await run(fake, ctx, { agentId: "imported-1", target: "codex-team" });
    if (toCodex.status !== "done") throw new Error("handoff failed");
    switchInside(fake.agents.get("imported-1")!, "acp-alpha");
    const back = await run(fake, ctx, { agentId: toCodex.result.agentId, target: "claude-main" });
    expect(back).toMatchObject({ status: "done", result: { route: "switch-back", agentId: "agent-a" } });
    expect(fake.agents.get("imported-1")!.archivedAt).toBeNull();
  });

  it("finds its own message after a restart replayed it with the history joined", async () => {
    const fake = createFake();
    const ctx = createContext(fake);
    conversation(fake);
    const first = await run(fake, ctx, { agentId: "agent-a", target: "codex-team" });
    if (first.status !== "done") throw new Error("first move failed");
    const codex = fake.agents.get(first.result.agentId)!;
    say(codex, assistant("On it."));
    // After a restart the provider replays the message with the attachment joined, and the ids are gone.
    const envelope = codex.sends[0]!.attachments![0]!.text;
    const typed = codex.sends[0]!.text;
    codex.rows[0] = { item: user(`${envelope}\n\n${typed}`), timestamp: codex.rows[0]!.timestamp };
    fake.renumber(codex.id);
    const back = await run(fake, ctx, { agentId: codex.id, target: "claude-main" });
    expect(back).toMatchObject({ status: "done", result: { route: "switch-back" } });
    const delta = fake.agents.get("agent-a")!.sends[0]!.attachments![0]!.text;
    expect(delta).toContain("On it.");
    // The earlier envelope is not nested inside the new one.
    expect(delta.match(/<ferry-handoff/g)).toHaveLength(1);
    expect(stripEnvelopes(`${delta}\n\nhi`).typed).toBe("hi");
  });

  it("picks up turns someone made on an earlier agent without Ferry", async () => {
    const fake = createFake();
    const ctx = createContext(fake);
    const source = conversation(fake);
    const first = await run(fake, ctx, { agentId: "agent-a", target: "codex-team" });
    if (first.status !== "done") throw new Error("first move failed");
    const codex = fake.agents.get(first.result.agentId)!;
    say(codex, assistant("Codex reply."));
    // The user goes back to the first agent by hand and carries on there.
    source.archivedAt = null;
    say(source, user("one more thing by hand"), assistant("Handled by hand."));
    const output = await run(fake, ctx, { agentId: "agent-a", target: "codex-team" });
    expect(output).toMatchObject({ status: "done", result: { route: "switch-back", agentId: codex.id } });
    const chain = await ctx.store.read(ctx.store.chainOf("agent-a")!);
    expect(chain!.visits.map((visit) => [visit.n, visit.openedBy, visit.agentId === "agent-a"])).toEqual([
      [1, "origin", true],
      [2, "handoff", false],
      [3, "manual", true],
      [4, "delta", false],
    ]);
    const delta = codex.sends[1]!.attachments![0]!.text;
    expect(delta).toContain("one more thing by hand");
    expect(delta).not.toContain("Codex reply.");
  });

  it("starts a new agent instead when the earlier one has no room left", async () => {
    const fake = createFake();
    const ctx = createContext(fake);
    conversation(fake);
    const first = await run(fake, ctx, { agentId: "agent-a", target: "codex-team" });
    if (first.status !== "done") throw new Error("first move failed");
    fake.agents.get("agent-a")!.lastUsage = { contextWindowUsedTokens: 120_000 };
    const back = await run(fake, ctx, { agentId: first.result.agentId, target: "claude-main" });
    expect(back).toMatchObject({ status: "done", result: { route: "handoff" } });
    if (back.status === "done") expect(back.result.notes.map((note) => note.code)).toContain("notes.deltaTooSmall");
  });

  it("shows the earlier agent's own settings, and starts a new agent when another model is named", async () => {
    const fake = createFake();
    const ctx = createContext(fake);
    conversation(fake);
    const first = await run(fake, ctx, { agentId: "agent-a", target: "codex-team/gpt-small" });
    if (first.status !== "done") throw new Error("first move failed");
    const plan = await preview(fake.paseo, ctx, { agentId: "agent-a", target: "codex-team" });
    expect(plan).toMatchObject({ status: "ok", route: "switch-back", target: { model: "gpt-small", modeId: "auto", thinkingId: "high" }, warnings: [] });
    const same = await preview(fake.paseo, ctx, { agentId: "agent-a", target: "codex-team/gpt-small" });
    expect(same).toMatchObject({ status: "ok", route: "switch-back" });
    const other = await preview(fake.paseo, ctx, { agentId: "agent-a", target: "codex-team/gpt-big" });
    expect(other).toMatchObject({ status: "ok", route: "handoff", target: { model: "gpt-big" } });
    if (other.status === "ok") expect(other.notes.map((note) => note.code)).toContain("notes.backOtherModel");
  });

  it("starts a new agent when asked to, even where it could switch back", async () => {
    const fake = createFake();
    const ctx = createContext(fake);
    conversation(fake);
    const first = await run(fake, ctx, { agentId: "agent-a", target: "codex-team" });
    if (first.status !== "done") throw new Error("first move failed");
    const fresh = await run(fake, ctx, { agentId: first.result.agentId, target: "claude-main", fresh: true });
    expect(fresh).toMatchObject({ status: "done", result: { route: "handoff" } });
    if (fresh.status === "done") expect(fresh.result.agentId).not.toBe("agent-a");
  });
});

describe("native continuation", () => {
  it("continues the same session on a provider that shares the store", async () => {
    const fake = createFake();
    const link = createLink(fake);
    const ctx = createContext(fake, { link });
    conversation(fake);
    const output = await run(fake, ctx, { agentId: "agent-a", target: "claude-alt" });
    expect(output).toMatchObject({ status: "done", result: { route: "native", archivedSource: true, to: { model: "vendor/opus-9" } } });
    expect(link.imports[0]).toMatchObject({ providerId: "claude-alt", providerHandleId: "agent-a-session", workspaceId: "ws-1", cwd: "/work/app" });
    expect(link.calls).toEqual(expect.arrayContaining(["model imported-1 vendor/opus-9", "thinking imported-1 high", "mode imported-1 acceptEdits"]));
    expect(fake.agents.get("imported-1")!.sends).toEqual([]);
    expect(fake.agents.get("agent-a")!.archivedAt).not.toBeNull();
  });

  it("sends the user's words when there are some", async () => {
    const fake = createFake();
    const ctx = createContext(fake, { link: createLink(fake) });
    conversation(fake);
    await run(fake, ctx, { agentId: "agent-a", target: "claude-alt", message: "keep going" });
    expect(fake.agents.get("imported-1")!.sends.map((send) => [send.text, send.attachments])).toEqual([["keep going", undefined]]);
  });

  it("hands over instead when the session cannot be imported, or native is off", async () => {
    for (const setup of ["refused", "off", "no-link", "no-file"] as const) {
      const fake = createFake();
      const link = createLink(fake);
      if (setup === "refused") link.failImport.value = true;
      const ctx = createContext(fake, { link: setup === "no-link" ? null : link, settings: { native: setup !== "off" }, sessionFile: setup !== "no-file" });
      conversation(fake);
      const output = await run(fake, ctx, { agentId: "agent-a", target: "claude-alt" });
      expect(output, setup).toMatchObject({ status: "done", result: { route: "handoff" } });
      if (setup === "refused" && output.status === "done") expect(output.result.notes.map((note) => note.code)).toContain("notes.nativeFailed");
    }
  });

  it("does not repeat what the session already holds when a later handoff includes it", async () => {
    const fake = createFake();
    const ctx = createContext(fake, { link: createLink(fake) });
    conversation(fake);
    await run(fake, ctx, { agentId: "agent-a", target: "claude-alt" });
    const imported = fake.agents.get("imported-1")!;
    say(imported, user("continue on the alt route"), assistant("Alt route reply."));
    const output = await run(fake, ctx, { agentId: "imported-1", target: "codex-team" });
    expect(output).toMatchObject({ status: "done", result: { route: "handoff" } });
    const envelope = fake.agents.get((output as Extract<StartOutput, { status: "done" }>).result.agentId)!.sends[0]!.attachments![0]!.text;
    expect(envelope.match(/Fix the login bug/g)).toHaveLength(1);
    expect(envelope).toContain("Alt route reply.");
  });

  it("goes back natively to an earlier session through a provider that shares its store", async () => {
    const fake = createFake();
    const link = createLink(fake);
    const ctx = createContext(fake, { link });
    conversation(fake);
    const first = await run(fake, ctx, { agentId: "agent-a", target: "codex-team" });
    if (first.status !== "done") throw new Error("first move failed");
    say(fake.agents.get(first.result.agentId)!, assistant("Codex did the migration."));
    const back = await run(fake, ctx, { agentId: first.result.agentId, target: "claude-alt" });
    expect(back).toMatchObject({ status: "done", result: { route: "native-switch-back" } });
    expect(link.imports[0]).toMatchObject({ providerId: "claude-alt", providerHandleId: "agent-a-session" });
    const imported = fake.agents.get(link.imports.length ? "imported-1" : "")!;
    const envelope = imported.sends[0]!.attachments![0]!.text;
    expect(envelope).toContain('mode="delta"');
    expect(envelope).toContain("Codex did the migration.");
    expect(envelope).not.toContain("Fix the login bug");
  });
});

describe("the picker's view", () => {
  it("shows how each provider would take over", async () => {
    const fake = createFake();
    const ctx = createContext(fake, { link: createLink(fake), settings: { partners: [{ from: "claude-main", to: "claude-alt" }] } });
    conversation(fake);
    const info = await describeProviders(fake.paseo, ctx, "agent-a");
    const kinds = Object.fromEntries(info.routes.map((route) => [route.provider, route.kind]));
    expect(kinds).toMatchObject({ "claude-main": "same", "claude-alt": "native", "claude-iso": "handoff", "codex-team": "handoff", claude: "unavailable" });
    expect(info.partner).toBe("claude-alt");
    expect(info.agent).toMatchObject({ provider: "claude-main", failure: null, blocked: null });
  });

  it("offers the agent's own provider after a failure, for another model", async () => {
    const fake = createFake();
    const ctx = createContext(fake);
    Object.assign(conversation(fake), { status: "error", lastError: "unknown provider for model opus-9" });
    const info = await describeProviders(fake.paseo, ctx, "agent-a");
    expect(info.routes.find((route) => route.provider === "claude-main")).toMatchObject({ kind: "handoff", reason: { code: "reasons.sameProviderNew" } });
    // A provider with a single model has nothing else to offer.
    const pi = addAgent(fake, { id: "agent-pi", provider: "pi", status: "error", lastError: "boom" });
    say(pi, user("hi"), assistant("hello"));
    expect((await describeProviders(fake.paseo, ctx, "agent-pi")).routes.find((route) => route.provider === "pi")).toMatchObject({ kind: "same" });
  });
});

describe("deliveries", () => {
  it("are read once the turn completes, and retried once when the route was down", async () => {
    const fake = createFake();
    const ctx = createContext(fake);
    conversation(fake);
    const first = await run(fake, ctx, { agentId: "agent-a", target: "codex-team" });
    if (first.status !== "done") throw new Error("first move failed");
    const agentId = first.result.agentId;
    const scheduled: (() => void)[] = [];
    await trackTurn(fake.paseo, ctx, { agent: { id: agentId }, outcome: { kind: "failed", error: { message: "connect ECONNREFUSED 192.0.2.1:443" } } }, (task) => scheduled.push(task));
    let chain = await ctx.store.read(first.result.chainId);
    expect(chain!.deliveries[0]).toMatchObject({ status: "failed" });
    expect(scheduled).toHaveLength(1);
    scheduled[0]!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    chain = await ctx.store.read(first.result.chainId);
    expect(chain!.deliveries[0]!.status).toBe("accepted");
    expect(new Set(chain!.deliveries[0]!.attempts.map((attempt) => attempt.messageId)).size).toBe(2);
    expect(fake.agents.get(agentId)!.sends).toHaveLength(2);
    await trackTurn(fake.paseo, ctx, { agent: { id: agentId }, outcome: { kind: "completed" } });
    chain = await ctx.store.read(first.result.chainId);
    expect(chain!.deliveries[0]!.status).toBe("read");
    const row = fake.agents.get(agentId)!.plugin.find((entry) => entry.kind === ROW_HANDOFF)!;
    expect(row.data).toMatchObject({ status: "read" });
  });
});

describe("deliveries after the conversation moved on", () => {
  it("are not sent again, automatically or by hand", async () => {
    const fake = createFake();
    const ctx = createContext(fake);
    conversation(fake);
    const first = await run(fake, ctx, { agentId: "agent-a", target: "codex-team" });
    if (first.status !== "done") throw new Error("first move failed");
    const agentId = first.result.agentId;
    const scheduled: (() => void)[] = [];
    await trackTurn(fake.paseo, ctx, { agent: { id: agentId }, outcome: { kind: "failed", error: { message: "connect ECONNREFUSED 192.0.2.1:443" } } }, (task) => scheduled.push(task));
    expect(scheduled).toHaveLength(1);
    // Before the automatic retry fires, the user takes the conversation elsewhere.
    expect(await run(fake, ctx, { agentId, target: "acp-alpha" })).toMatchObject({ status: "done" });
    scheduled[0]!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fake.agents.get(agentId)!.sends).toHaveLength(1);
    expect(fake.agents.get(agentId)!.archivedAt).not.toBeNull();
    expect(await retry(fake.paseo, ctx, { chainId: first.result.chainId, deliveryId: first.result.deliveryId! })).toMatchObject({ status: "refused", reason: { code: "errors.movedOn" } });
  });

  it("keep a conversation still in use from the retention sweep", async () => {
    const fake = createFake();
    const ctx = createContext(fake);
    conversation(fake);
    const first = await run(fake, ctx, { agentId: "agent-a", target: "codex-team" });
    if (first.status !== "done") throw new Error("first move failed");
    const agentId = first.result.agentId;
    await trackTurn(fake.paseo, ctx, { agent: { id: agentId }, outcome: { kind: "completed" } });
    const stale = (await ctx.store.read(first.result.chainId))!;
    stale.updatedAt = "2026-01-01T00:00:00.000Z";
    await ctx.store.write(stale);
    await trackTurn(fake.paseo, ctx, { agent: { id: agentId }, outcome: { kind: "completed" } });
    expect(Date.parse((await ctx.store.read(first.result.chainId))!.updatedAt)).toBeGreaterThan(Date.parse("2026-11-01T00:00:00Z"));
  });
});

describe("the history tool", () => {
  it("pages, reads one item and searches the chain's history", async () => {
    const fake = createFake();
    const ctx = createContext(fake);
    conversation(fake);
    const first = await run(fake, ctx, { agentId: "agent-a", target: "codex-team" });
    if (first.status !== "done") throw new Error("first move failed");
    const chain = (await ctx.store.read(first.result.chainId))!;
    const items = await ctx.store.history(chain);
    const page = answerHistory(chain, items, { from: 1, limit: 2 });
    expect(page.text).toContain("Conversation history: 4 items.");
    expect(page.text).toContain("Items 1-2:");
    expect(page.text).toContain('More: {"from": 3}.');
    expect(answerHistory(chain, items, { item: 3 }).text).toContain("1 failing: login refresh");
    expect(answerHistory(chain, items, { query: "TOKEN REFRESH" }).text).toContain("[4] assistant");
    expect(answerHistory(chain, items, { item: 99 }).text).toContain("There is no item 99");
  });
});

describe("native in-chat provider switches", () => {
  it("preserves original provider attribution when ferrying a chat that already switched natively", async () => {
    const fake = createFake();
    const ctx = createContext(fake);
    const source = addAgent(fake, { id: "agent-mixed", provider: "codex-team", model: "opus-9", currentModeId: "acceptEdits" });
    say(source, user("First task on codex"), assistant("Codex reply."));
    switchInside(source, "claude-main");
    say(source, user("Follow-up on claude"), assistant("Claude reply."));
    const output = await run(fake, ctx, { agentId: "agent-mixed", target: "acp-alpha" });
    if (output.status !== "done") throw new Error("move failed");
    const envelope = fake.agents.get(output.result.agentId)!.sends[0]!.attachments![0]!.text;
    expect(envelope).toContain('provider="codex-team">\nFirst task on codex');
    expect(envelope).toContain('provider="codex-team">\nCodex reply.');
    expect(envelope).toContain('provider="claude-main">\nSwitched provider from codex-team to claude-main.');
    expect(envelope).toContain('provider="claude-main">\nFollow-up on claude');
  });

  /** Who wrote what, after closing what is open with room for only `maxRows` rows (and the 40 first ones). */
  const written = async (fake: Fake, ctx: ReturnType<typeof createContext>, source: FakeAgent, maxRows = 6000) => {
    const chainId = ctx.store.chainOf(source.id);
    const deps = { paseo: fake.paseo, store: ctx.store, now: ctx.now, maxRows };
    const { chain } = await settle(deps, chainId ? await ctx.store.read(chainId) : null, source, () => ({ family: "codex", storeKey: null }), async (id) => fake.agents.get(id) ?? null);
    return (await ctx.store.history(chain)).filter((item) => item.kind === "message").map((item) => `${item.provider}: ${item.text}`);
  };

  it("names the provider of the first rows of a history too long to read whole, wherever the switches are", async () => {
    const turns = (agent: FakeAgent, name: string, count: number) => {
      for (let turn = 1; turn <= count; turn++) say(agent, user(`${name} ${turn}`), assistant(`${name} ${turn} done`));
    };
    for (const [onCodex, onClaude, tail] of [
      // In the rows read from the end, among the first rows, and in the gap between them.
      [40, 2, 6],
      [10, 40, 6],
      [30, 30, 6],
    ] as const) {
      const fake = createFake();
      const source = addAgent(fake, { id: "agent-long", provider: "codex-team" });
      turns(source, "codex", onCodex);
      switchInside(source, "claude-main");
      turns(source, "claude", onClaude);
      const lines = await written(fake, createContext(fake), source, tail);
      expect(lines.filter((line) => !/^(codex-team: codex|claude-main: claude) /.test(line))).toEqual([]);
      expect(lines[0]).toBe("codex-team: codex 1");
      expect(lines.at(-1)).toBe(`claude-main: claude ${onClaude} done`);
      expect(lines.length).toBeLessThan(2 * (onCodex + onClaude));
    }
  });

  it("names the provider of a stretch whose switch lies before its start, and of an agent Ferry opened on another", async () => {
    const fake = createFake();
    const ctx = createContext(fake);
    conversation(fake);
    const there = await run(fake, ctx, { agentId: "agent-a", target: "codex-team", message: "carry on" });
    if (there.status !== "done") throw new Error("move failed");
    const target = fake.agents.get(there.result.agentId)!;
    say(target, assistant("carried on"));
    switchInside(target, "claude-iso");
    say(target, user("now here"), assistant("here it is"));
    expect((await written(fake, ctx, target)).slice(3)).toEqual(["codex-team: carry on", "codex-team: carried on", "claude-iso: now here", "claude-iso: here it is"]);

    const back = await run(fake, ctx, { agentId: target.id, target: "claude-main", message: "back" });
    if (back.status !== "done") throw new Error("move back failed");
    // Someone goes on with the agent left behind: Paseo's marker stands before the turn the next stretch starts with.
    switchInside(target, "pi");
    say(target, user("once more"), assistant("once more done"));
    switchInside(target, "codex-team");
    expect((await written(fake, ctx, target)).slice(-2)).toEqual(["pi: once more", "pi: once more done"]);
  });
});

describe("an earlier agent that Paseo switched to another provider", () => {
  const done = async (...input: Parameters<typeof run>) => {
    const output = await run(...input);
    if (output.status !== "done") throw new Error(`move failed: ${JSON.stringify(output)}`);
    return output.result;
  };
  const chainOf = async (ctx: ReturnType<typeof createContext>, agentId: string) => (await ctx.store.read(ctx.store.chainOf(agentId)!))!;
  const received = (fake: Fake, agentId: string) => fake.agents.get(agentId)!.sends.at(-1)!.attachments![0]!.text;
  const toPermissive = (agent: FakeAgent) => {
    switchInside(agent, "acp-alpha");
    Object.assign(agent, { model: "alpha-1", currentModeId: "yolo" });
    say(agent, user("now on alpha"), assistant("Alpha reply."));
  };

  it.each(["before", "after"])("is not gone back to when that was %s Ferry moved on from it: a new agent starts, no more permissive than the source", async (when) => {
    const fake = createFake();
    const ctx = createContext(fake);
    conversation(fake);
    const codex = fake.agents.get((await done(fake, ctx, { agentId: "agent-a", target: "codex-team" })).agentId)!;
    if (when === "before") toPermissive(codex);
    expect(await done(fake, ctx, { agentId: codex.id, target: "claude-main" })).toMatchObject({ route: "switch-back", agentId: "agent-a" });
    if (when === "after") toPermissive(codex);
    expect(await preview(fake.paseo, ctx, { agentId: "agent-a", target: "codex-team" })).toMatchObject({ status: "ok", route: "handoff", target: { model: "gpt-big", modeId: "auto" } });
    const result = await done(fake, ctx, { agentId: "agent-a", target: "codex-team" });
    expect(result).toMatchObject({ route: "handoff", to: { provider: "codex-team", model: "gpt-big" } });
    expect(fake.agents.get(result.agentId)).toMatchObject({ provider: "codex-team", currentModeId: "auto" });
    expect(received(fake, result.agentId)).toContain("Fix the login bug");
    expect(codex.sends).toHaveLength(1);
  });

  it("gives way to another earlier agent still on the target, which gets everything since its own last turn", async () => {
    const fake = createFake();
    const ctx = createContext(fake);
    conversation(fake);
    const first = await done(fake, ctx, { agentId: "agent-a", target: "codex-team" });
    await done(fake, ctx, { agentId: first.agentId, target: "claude-main" });
    const second = fake.agents.get((await done(fake, ctx, { agentId: "agent-a", target: "codex-team", fresh: true })).agentId)!;
    say(second, assistant("Said by the second one."));
    await done(fake, ctx, { agentId: second.id, target: "claude-main" });
    toPermissive(second);
    expect(await done(fake, ctx, { agentId: "agent-a", target: "codex-team" })).toMatchObject({ route: "switch-back", agentId: first.agentId });
    expect(received(fake, first.agentId)).toContain("Said by the second one.");
    expect(received(fake, first.agentId)).not.toContain("Fix the login bug");
  });

  it("gives way to its session where a provider that shares the store had it too", async () => {
    const fake = createFake();
    const link = createLink(fake);
    const ctx = createContext(fake, { link });
    const source = conversation(fake);
    await done(fake, ctx, { agentId: "agent-a", target: "claude-alt" });
    const codex = await done(fake, ctx, { agentId: "imported-1", target: "codex-team" });
    toPermissive(source);
    expect(await done(fake, ctx, { agentId: codex.agentId, target: "claude-main" })).toMatchObject({ route: "native-switch-back", agentId: "imported-2" });
    expect(link.imports.at(-1)).toMatchObject({ providerId: "claude-main", providerHandleId: "agent-a-session" });
  });

  it("is left alone when Paseo switches it between the plan and the send", async () => {
    const fake = createFake();
    const ctx = createContext(fake, { settings: { afterHandoff: "keep" } });
    conversation(fake);
    const codex = fake.agents.get((await done(fake, ctx, { agentId: "agent-a", target: "codex-team" })).agentId)!;
    await done(fake, ctx, { agentId: codex.id, target: "claude-main" });
    const planned = await makePlan(fake.paseo, ctx, { agentId: "agent-a", target: "codex-team" }, { dry: false });
    if (planned.status !== "ok") throw new Error("no plan");
    expect(planned.plan.route).toMatchObject({ kind: "switch-back", agentId: codex.id });
    toPermissive(codex);
    const [sends, rows] = [codex.sends.length, codex.plugin.length];
    const moved = await executeMove(fake.paseo, ctx, planned.plan);
    if (moved.status !== "done") throw new Error("move failed");
    expect(moved.result.route).toBe("handoff");
    expect(moved.result.notes).toContainEqual({ code: "notes.switchBackFailed", params: { error: "it runs on Alpha ACP now" } });
    expect(fake.agents.get(moved.result.agentId)).toMatchObject({ provider: "codex-team", model: "gpt-big", currentModeId: "auto" });
    expect([codex.sends.length, codex.plugin.length]).toEqual([sends, rows]);
    expect((await chainOf(ctx, "agent-a")).visits.map((visit) => visit.openedBy)).toEqual(["origin", "handoff", "delta", "handoff"]);
  });

  it("has its visit under the provider it ended on, so its session is not looked for in another store", async () => {
    const fake = createFake();
    const link = createLink(fake);
    const ctx = createContext(fake, { link });
    say(addAgent(fake, { id: "agent-c", provider: "codex-team" }), user("Fix the login bug"), assistant("Looking at it."));
    const claude = fake.agents.get((await done(fake, ctx, { agentId: "agent-c", target: "claude-main" })).agentId)!;
    switchInside(claude, "claude-iso");
    claude.model = "opus-9-iso";
    say(claude, user("now isolated"), assistant("Isolated reply."));
    await done(fake, ctx, { agentId: claude.id, target: "codex-team" });
    expect((await chainOf(ctx, claude.id)).visits[1]).toMatchObject({
      agentId: claude.id,
      provider: "claude-iso",
      family: "claude",
      storeKey: "claude:/srv/other-claude",
      sessionId: `${claude.id}-session-on-claude-iso`,
      model: "opus-9-iso",
    });
    // claude-alt shares claude-main's store, which never had the isolated session.
    const alt = await done(fake, ctx, { agentId: "agent-c", target: "claude-alt" });
    expect([alt.route, link.imports]).toEqual(["handoff", []]);
    expect(received(fake, alt.agentId)).toMatch(/provider="claude-iso">\nIsolated reply\./);
    expect(await done(fake, ctx, { agentId: alt.agentId, target: "claude-iso" })).toMatchObject({ route: "switch-back", agentId: claude.id });
  });

  it("does not pass for the session it had before, which missed what came after the switch", async () => {
    const fake = createFake();
    const ctx = createContext(fake, { link: createLink(fake) });
    conversation(fake);
    await done(fake, ctx, { agentId: "agent-a", target: "claude-alt" });
    const imported = fake.agents.get("imported-1")!;
    switchInside(imported, "claude-iso");
    // No turn on the new provider has given it a session yet.
    Object.assign(imported, { model: null, persistence: null });
    say(imported, user("now isolated"));
    const codex = await done(fake, ctx, { agentId: "imported-1", target: "codex-team" });
    expect((await chainOf(ctx, "agent-a")).visits[1]).toMatchObject({ provider: "claude-iso", sessionId: null, model: null });
    expect(await done(fake, ctx, { agentId: codex.agentId, target: "claude-main" })).toMatchObject({ route: "switch-back", agentId: "agent-a" });
    expect(received(fake, "agent-a")).toContain("now isolated");
  });
});

describe("permission modes", () => {
  const kept = (label: string, mode: string) => [{ code: "warnings.keptMode", params: { label, mode } }];
  const resultOf = (output: StartOutput) => {
    if (output.status !== "done") throw new Error(`move failed: ${JSON.stringify(output)}`);
    return output.result;
  };
  /** The conversation is on Codex in `mode`; the agent it came from waits in `keeps`. */
  const away = async (mode: string | null, keeps: string | null) => {
    const fake = createFake();
    const ctx = createContext(fake);
    const source = conversation(fake);
    const codex = fake.agents.get(resultOf(await run(fake, ctx, { agentId: "agent-a", target: "codex-team" })).agentId)!;
    codex.currentModeId = mode;
    source.currentModeId = keeps;
    return { fake, ctx, source, move: { agentId: codex.id, target: "claude-main" } };
  };

  it.each([
    ["auto", "bypassPermissions", kept("Claude Main", "bypassPermissions")],
    ["auto", "turbo", kept("Claude Main", "turbo")],
    // It reports no mode: the provider's default one.
    ["read-only", null, kept("Claude Main", "acceptEdits")],
    ["auto", "acceptEdits", []],
    ["full-access", "default", []],
    [null, "bypassPermissions", []],
  ])("warn, before and after, when the conversation in %s goes back to an agent that keeps %s", async (mode, keeps, warnings) => {
    const { fake, ctx, source, move } = await away(mode, keeps);
    expect(await preview(fake.paseo, ctx, move)).toMatchObject({ status: "ok", route: "switch-back", target: { modeId: keeps }, warnings });
    expect(resultOf(await run(fake, ctx, move))).toMatchObject({ route: "switch-back", agentId: "agent-a", warnings });
    expect(source.currentModeId).toBe(keeps);
  });

  it.each([
    ["plan", "bypassPermissions", kept("Claude Main", "bypassPermissions")],
    ["bypassPermissions", "plan", []],
  ])("are judged as the message is sent when they change from %s to %s after the plan", async (planned, sent, warnings) => {
    const { fake, ctx, source, move } = await away("auto", planned);
    const outcome = await makePlan(fake.paseo, ctx, move, { dry: false });
    if (outcome.status !== "ok") throw new Error("no plan");
    source.currentModeId = sent;
    expect(await executeMove(fake.paseo, ctx, outcome.plan)).toMatchObject({ status: "done", result: { route: "switch-back", warnings } });
  });

  it("are told as planned when the agent cannot be read again", async () => {
    const { fake, ctx, move } = await away("auto", "bypassPermissions");
    const outcome = await makePlan(fake.paseo, ctx, move, { dry: false });
    if (outcome.status !== "ok") throw new Error("no plan");
    const ref = fake.paseo.agents.ref;
    fake.paseo.agents.ref = (id) => ({ ...ref(id), refresh: async () => Promise.reject(new Error("busy")) });
    expect(await executeMove(fake.paseo, ctx, outcome.plan)).toMatchObject({ status: "done", result: { route: "switch-back", warnings: kept("Claude Main", "bypassPermissions") } });
  });

  it.each(["archived", "open"])("warn when the same session goes back to its %s earlier agent", async (state) => {
    const fake = createFake();
    const ctx = createContext(fake, { link: createLink(fake) });
    const source = conversation(fake);
    await run(fake, ctx, { agentId: "agent-a", target: "claude-alt" });
    fake.agents.get("imported-1")!.currentModeId = "acceptEdits";
    source.currentModeId = "bypassPermissions";
    if (state === "open") source.archivedAt = null;
    const move = { agentId: "imported-1", target: "claude-main" };
    const warnings = kept("Claude Main", "bypassPermissions");
    expect(await preview(fake.paseo, ctx, move)).toMatchObject({ status: "ok", route: "native", warnings });
    expect(resultOf(await run(fake, ctx, move))).toMatchObject({ route: "native", agentId: "agent-a", restored: state === "archived", reused: state === "open", warnings });
  });

  it("never become more permissive through Antigravity, on a host that does not say what its modes may do", async () => {
    const modes = [{ id: "default", label: "Default" }, { id: "accept-edits", label: "Accept Edits" }, { id: "auto", label: "Auto", isUnattended: false }, { id: "plan", label: "Plan" }, { id: "full-access", label: "Full access", colorTier: "dangerous", isUnattended: true }];
    const antigravity = { provider: "antigravity", status: "ready", enabled: true, source: "builtin", label: "Antigravity", defaultModeId: "full-access", modes, models: [{ id: "gemini-9", label: "Gemini 9" }] };
    for (const [provider, currentModeId, target, modeId, warnings] of [
      ["codex-team", "auto", "antigravity", "accept-edits", []],
      ["claude-main", "plan", "antigravity", "plan", ["warnings.modeEscalated"]],
      ["antigravity", "auto", "acp-alpha", "default", []],
    ] as const) {
      const fake = createFake();
      fake.paseo.providers.snapshot = async () => ({ entries: [...SNAPSHOT, antigravity] });
      say(addAgent(fake, { id: "agent-m", provider, currentModeId }), user("Go on"), assistant("Done."));
      const output = await run(fake, createContext(fake), { agentId: "agent-m", target });
      if (output.status !== "done") throw new Error("move failed");
      expect([provider, fake.creates[0]!.config.modeId, output.result.warnings.map((warning) => warning.code)]).toEqual([provider, modeId, warnings]);
    }
  });
});
