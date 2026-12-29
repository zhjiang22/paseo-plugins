import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../server/i18n-server", () => ({ createLocaleService: () => ({ dispose() {}, ready: Promise.resolve() }) }));

import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectsRpc, readDashboardRpc, writeBoardRpc } from "../shared/board";
import { notesDeferred } from "../shared/composer";
import { launchRpc, launchStatusRpc, type LaunchInput } from "../shared/launch";
import { quickSendRpc } from "../shared/quick-send";
import { fakeDaemon, pluginOn, type Caller } from "./caller-host";

// Paseo 0.23 closes an RPC's client when the handler returns, and that client may see less than the plugin's own.

let home = "", sequence = 0, stops: (() => Promise<void>)[] = [];
const folder = () => join(home, "plugin-data", "project-notes");
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), "notes-own-client-")); process.env.PASEO_HOME = home; await mkdir(folder(), { recursive: true }); });
afterEach(async () => { await Promise.all(stops.splice(0).map(stop => stop())); await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });

function start(options: { scoped?: boolean; daemon?: ReturnType<typeof fakeDaemon> } = {}) {
  const daemon = options.daemon ?? fakeDaemon(["one", "two", "three"], ["prj_a", "prj_b"]), plugin = pluginOn(daemon, options.scoped ?? true);
  stops.push(plugin.stop);
  return { daemon, ...plugin };
}
type Call = ReturnType<typeof start>["call"];
const messageId = () => `message-${String(++sequence).padStart(4, "0")}`;
const message = (agentId: string, text = `Text for ${agentId}`) => ({ agentId, text, messageId: messageId() });
const write = async (call: Call, projectId: string, title = "Run the checks") => (await call(writeBoardRpc, { projectId, requestId: `request-${++sequence}`, operation: { type: "create", fields: { kind: "prompt", title, body: "All of them", status: "todo", priority: "normal", pinned: false } } })).itemId;
/** Adds a message to the ledger's file, as an earlier run of the plugin left it; in one step, as the ledger may be reading. */
async function left(message: { messageId: string; agentId: string; text: string; held?: string }) {
  const file = join(folder(), "deferred-send.json"), store = JSON.parse(await readFile(file, "utf8").catch(() => '{"version":1,"messages":[],"receipts":[],"sends":[]}'));
  store.messages.push({ createdAt: Date.now(), ...message });
  await writeFile(`${file}.test`, JSON.stringify(store)); await rename(`${file}.test`, file);
}
const reached = (daemon: ReturnType<typeof fakeDaemon>) => daemon.sent.map(({ by, agentId }) => `${agentId} by ${by}`).sort();
const busy = (daemon: ReturnType<typeof fakeDaemon>, ...ids: string[]) => { for (const id of ids) Object.assign(daemon.agents.get(id)!, { status: "running", activeTurn: { turnId: "t" } }); };
const idle = (daemon: ReturnType<typeof fakeDaemon>) => { for (const agent of daemon.agents.values()) Object.assign(agent, { status: "idle", activeTurn: null }); };

describe("messages that outlive their RPC", () => {
  it.each([["Paseo 0.23", true], ["an older host", false]] as const)("delivers a scheduled message after its RPC has ended on %s", async (_name, scoped) => {
    const { daemon, call } = start({ scoped });
    expect(await call(notesDeferred.enqueue, { ...message("one"), notBefore: Date.now() + 150 })).toMatchObject({ state: "queued" });
    // The app goes on polling; those calls' clients close too.
    await call(notesDeferred.list, {});
    await vi.waitFor(() => expect(reached(daemon)).toEqual(["one by plugin"]), { timeout: 3_000 });
  });

  // The ledger looks again every 5 s, so all three ways to wait for the end of a turn share one wait.
  it("delivers what waited for the end of a turn: queued, sent anyway, and a quick prompt", async () => {
    const { daemon, call } = start(), itemId = await write(call, "prj_a"), held = { ...message("two"), held: "No result came back" };
    busy(daemon, "one", "two", "three");
    expect(await call(notesDeferred.enqueue, message("one"))).toMatchObject({ state: "queued" });
    expect(await call(quickSendRpc, { agentId: "three", projectId: "prj_a", itemId, messageId: messageId(), wait: true })).toMatchObject({ status: "queued" });
    // Not before: with only a held message, the ledger's next look is a minute away.
    await left(held);
    expect(await call(notesDeferred.resume, { messageId: held.messageId })).toMatchObject({ state: "queued" });
    expect(daemon.sent).toEqual([]);
    idle(daemon);
    await vi.waitFor(() => expect(reached(daemon)).toEqual(["one by plugin", "three by plugin", "two by plugin"]), { timeout: 12_000, interval: 100 });
  }, 20_000);

  it("delivers what a reload left waiting before any call; an older host needs one", async () => {
    await left(message("one"));
    const { daemon } = start();
    await vi.waitFor(() => expect(reached(daemon)).toEqual(["one by plugin"]), { timeout: 3_000 });
    await stops.pop()!();
    await left(message("one"));
    const older = start({ scoped: false });
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(older.daemon.sent).toEqual([]);
    await older.call(notesDeferred.list, {});
    await vi.waitFor(() => expect(reached(older.daemon)).toEqual(["one by plugin"]), { timeout: 3_000 });
  });

  it("sends now on the plugin's own client, as a slow Agent answers after the RPC; the caller's only reads the Agent", async () => {
    const { daemon, call } = start(), itemId = await write(call, "prj_a"), used: string[] = [];
    expect(await call(notesDeferred.send, message("one"), { used })).toMatchObject({ status: "sent" });
    expect(await call(quickSendRpc, { agentId: "two", projectId: "prj_a", itemId, messageId: messageId() }, { used })).toMatchObject({ status: "sent" });
    expect(reached(daemon)).toEqual(["one by plugin", "two by plugin"]);
    expect(used).toEqual(["agents.refresh", "agents.refresh"]);
  });
});

describe("who may message an Agent on Paseo 0.23", () => {
  const readOnly = ["daemon.manage", "workspace.read", "workspace.manage"];
  it.each<[string, Caller, RegExp]>([
    ["cannot read it", { hidden: ["one"] }, /one is outside session scope/],
    ["lacks workspace.write", { permissions: readOnly }, /需要 workspace\.write 权限/],
  ])("refuses every way to send for a caller who %s", async (_name, caller, reason) => {
    const held = { ...message("one"), held: "No result came back" };
    await left(held);
    const { daemon, call } = start(), itemId = await write(call, "prj_a"), quick = () => ({ agentId: "one", projectId: "prj_a", itemId, messageId: messageId() });
    const refused = { status: "refused", message: expect.stringMatching(reason) };
    expect(await call(notesDeferred.send, message("one"), caller)).toEqual(refused);
    expect(await call(quickSendRpc, quick(), caller)).toEqual(refused);
    expect(await call(quickSendRpc, { ...quick(), wait: true }, caller)).toEqual(refused);
    await expect(call(notesDeferred.enqueue, message("one"), caller)).rejects.toThrow(reason);
    await expect(call(notesDeferred.enqueue, { ...message("one"), notBefore: Date.now() + 50 }, caller)).rejects.toThrow(reason);
    await expect(call(notesDeferred.resume, { messageId: held.messageId }, caller)).rejects.toThrow(reason);
    expect(await call(notesDeferred.list, {})).toMatchObject([{ messageId: held.messageId, state: "held" }]);
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(daemon.sent).toEqual([]);
  });

  it("answers for an Agent that is gone as before", async () => {
    const { call } = start();
    expect(await call(notesDeferred.send, message("gone"))).toMatchObject({ status: "gone" });
    expect(await call(notesDeferred.resume, { messageId: "message-unknown" })).toBeNull();
  });
});

describe("launches on Paseo 0.23", () => {
  const input = (itemId: string, patch: Partial<LaunchInput> = {}): LaunchInput => ({ launchId: `launch-${String(++sequence).padStart(6, "0")}`, sourceProjectId: "prj_a", itemId, projectId: "prj_a", title: "Checks", prompt: "Run them", isolation: "local", provider: "example", model: "m1", ...patch });
  async function outcome(call: Call, launchId: string) {
    return vi.waitFor(async () => { const receipt = await call(launchStatusRpc, { launchId }); expect(receipt?.stage).toMatch(/^(started|rejected|uncertain)$/); return receipt!; }, { timeout: 3_000 });
  }

  it("goes on after its RPC, on the plugin's own client, with what the caller's read", async () => {
    const { daemon, call } = start(), launch = input(await write(call, "prj_a")), used: string[] = [];
    expect((await call(launchRpc, launch, { used })).error).toBeNull();
    expect(await outcome(call, launch.launchId)).toMatchObject({ stage: "started", workspaceId: "workspace-1", agentId: "launched" });
    expect([daemon.created, reached(daemon)]).toEqual([[{ by: "plugin", projectId: "prj_a" }], ["launched by plugin"]]);
    expect(used.sort()).toEqual(["config.get", "projects.list", "providers.snapshot", "terminals.list"]);
  });

  it.each<[string, Caller, RegExp]>([
    ["cannot see", { hidden: ["prj_b"] }, /目标项目已经不存在.*尚未创建/],
    ["may not work in", { hidden: ["/repo/prj_b"] }, /\/repo\/prj_b is outside session scope.*尚未创建/],
  ])("creates nothing in a project the caller %s", async (_name, caller, reason) => {
    const { daemon, call } = start(), launch = input(await write(call, "prj_a"), { projectId: "prj_b" });
    expect(await call(launchRpc, launch, caller)).toMatchObject({ stage: "rejected", error: expect.stringMatching(reason) });
    expect(await outcome(call, launch.launchId)).toMatchObject({ stage: "rejected" });
    expect([daemon.created, daemon.sent]).toEqual([[], []]);
  });

  it.each(["workspace.manage", "workspace.write"])("is refused without %s, and leaves no record", async missing => {
    const { daemon, call } = start(), launch = input(await write(call, "prj_a"));
    await expect(call(launchRpc, launch, { permissions: ["daemon.manage", "workspace.read", "workspace.write", "workspace.manage"].filter(name => name !== missing) })).rejects.toThrow(/需要 workspace\.manage 和 workspace\.write 权限/);
    expect(await call(launchStatusRpc, { launchId: launch.launchId })).toBeNull();
    expect(await readdir(join(folder(), "launches")).catch(() => [])).toEqual([]);
    expect(daemon.created).toEqual([]);
  });

  it("does not tell the Agent the name of a source project the caller cannot see", async () => {
    const { daemon, call } = start(), launch = input(await write(call, "prj_b"), { sourceProjectId: "prj_b" });
    await call(launchRpc, launch, { hidden: ["prj_b"] });
    expect(await outcome(call, launch.launchId)).toMatchObject({ stage: "started" });
    expect(daemon.sent[0]!.attachments![0]!.text).toContain("prj_b");
    expect(daemon.sent[0]!.attachments![0]!.text).not.toContain("Name of prj_b");
  });
});

describe("the project list on Paseo 0.23", () => {
  const limited: Caller = { hidden: ["prj_b"] };
  const names = async (call: Call, caller?: Caller) => (await call(projectsRpc, {}, caller)).projects.map(project => project.id).filter(id => id !== "__inbox__");
  const board = async (call: Call, caller?: Caller) => { const update = await call(readDashboardRpc, {}, caller); return update.unchanged ? [] : update.projects!.map(project => project.name).filter(name => name.startsWith("Name of")); };

  it("shows each caller their own projects, whoever asked before", async () => {
    const { call } = start();
    expect(await names(call)).toEqual(["prj_a", "prj_b"]);
    expect(await names(call, limited)).toEqual(["prj_a"]);
    expect(await board(call, limited)).toEqual(["Name of prj_a"]);
    expect(await board(call)).toEqual(["Name of prj_a", "Name of prj_b"]);
    const [mine, theirs] = await Promise.all([names(call), names(call, limited)]);
    expect([mine, theirs]).toEqual([["prj_a", "prj_b"], ["prj_a"]]);
  });

  it("shows a change with the next read, and watches with no caller's client", async () => {
    const { daemon, call } = start();
    expect(await board(call)).toHaveLength(2);
    daemon.projects.pop();
    expect(await board(call)).toEqual(["Name of prj_a"]);
    expect(daemon.watching).toEqual([]);
  });
});
