import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LABEL_CHAIN, ROW_HANDOFF } from "../shared/plugin-id";
import type { Chain } from "../shared/model";
import { providersRpc, retryRpc, startRpc, waitRpc, type MoveResult, type StartOutput } from "../shared/rpc";
import { createChainStore } from "../server/chain-store";
import { gate, hostOf, type Caller } from "./caller-host";
import { addAgent, assistant, CONFIG, createFake, createLink, say, scratchDir, SNAPSHOT, user, type FakeLink } from "./harness";

// The second connection, which only a host before 0.23 needs: a pretend one, or none (as where Paseo's files are missing).
let link: FakeLink | null = null;
vi.mock("../server/daemon-link", async (original) => ({
  ...(await original<typeof import("../server/daemon-link")>()),
  connectDaemon: async () => link ?? Promise.reject(new Error("no link")),
  installAnchors: async () => [],
  readDaemonAddress: async () => link ?? Promise.reject(new Error("no link")),
  resolveHostClient: async () => ({ entry: "", version: null }),
}));
vi.mock("../server/session-files", () => ({ findSessionFile: async () => "/home/tester/session.jsonl" }));

let home = "";
let sequence = 0;
let stops: (() => void)[] = [];
beforeEach(() => {
  home = scratchDir("home-");
  process.env.PASEO_HOME = home;
  link = null;
});
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.useRealTimers();
});

const folder = () => join(home, "plugin-data", "ferry");
const chains = (): Chain[] => (existsSync(join(folder(), "chains")) ? readdirSync(join(folder(), "chains")).map((name) => JSON.parse(readFileSync(join(folder(), "chains", name), "utf8")) as Chain) : []);

/** A host with the plugin and one conversation, on `agent-a` in workspace `ws-1` (folder `/work/app`). */
function start(scoped = true) {
  const fake = createFake();
  const source = addAgent(fake, { id: "agent-a", provider: "claude-main", model: "opus-9", currentModeId: "acceptEdits", thinkingOptionId: "high" });
  say(source, user("Fix the login bug"), assistant("The token refresh was missing; fixed it."));
  const host = hostOf(fake, scoped);
  stops.push(host.stop);
  const move = (input: { agentId?: string; target?: string; stopRunning?: boolean; requestId?: string } = {}, caller?: Caller) => host.call(startRpc, { requestId: `request-${++sequence}`, agentId: "agent-a", target: "codex-team", ...input }, caller);
  return { fake, source, ...host, move };
}
type Host = ReturnType<typeof start>;

const resultOf = (output: StartOutput): MoveResult => {
  if (output.status !== "done") throw new Error(`not done: ${JSON.stringify(output)}`);
  return output.result;
};
/** Moves the conversation to codex-team and marks what it was sent as failed, as when the turn on it failed. */
async function failedHandoff({ fake, move }: Host) {
  const result = resultOf(await move());
  const store = createChainStore(folder());
  const chain = (await store.read(result.chainId))!;
  Object.assign(chain.deliveries[0]!, { status: "failed", error: "boom" });
  await store.write(chain);
  return { target: fake.agents.get(result.agentId)!, input: { chainId: result.chainId, deliveryId: result.deliveryId! } };
}

const HOSTS = [
  ["Paseo 0.23", true],
  ["an older host", false],
] as const;

describe("a move that outlasts its RPC", () => {
  it.each(HOSTS)("finishes on %s, the running turn stopped first", async (_name, scoped) => {
    const host = start(scoped);
    const { fake, source, call, slow, changes } = host;
    link = createLink(fake);
    source.status = "running";
    const started = gate();
    slow.set("agents.create", started.promise);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const answer = host.move({ stopRunning: true });
    // Time stands still but for this: the stopped turn is looked at again after half a second.
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(100);
      expect(changes).toContain("plugin agents.create ws-1");
    }, { timeout: 5000 });
    await vi.advanceTimersByTimeAsync(20_000);
    const pending = await answer;
    if (pending.status !== "pending") throw new Error(`answered ${JSON.stringify(pending)}`);
    expect(pending.phase).toBe("creating");
    // The app is gone by now, or just waiting: nobody's client is open but the plugin's.
    started.open();
    const result = resultOf(await call(waitRpc, { opId: pending.opId }));
    expect(result).toMatchObject({ route: "handoff", archivedSource: true, warnings: [] });
    expect(result.notes.map((note) => note.code)).toContain("notes.stopped");
    expect(fake.creates).toHaveLength(1);
    expect(fake.agents.get(result.agentId)!.sends).toHaveLength(1);
    expect(source.archivedAt).not.toBeNull();
    expect(changes).toEqual([...(scoped ? ["plugin agents.cancel agent-a"] : []), "plugin agents.create ws-1", `plugin agents.send ${result.agentId}`, "plugin agents.archive agent-a"]);
    // The plugin's client stops the turn itself where it can; no second connection is opened then.
    expect(link.calls).toEqual(scoped ? [] : ["cancel agent-a", "close"]);
  });

  it("asks the caller's client and changes nothing with it", async () => {
    const { move, changes } = start();
    const used: string[] = [];
    resultOf(await move({}, { used }));
    expect(used).toEqual(["agents.refresh", "workspaces.refresh", "terminals.list", "agents.list"]);
    expect(changes.filter((change) => !change.startsWith("plugin "))).toEqual([]);
  });

  it("still runs once: a repeated request joins it, another one is refused", async () => {
    const { fake, move, slow, changes } = start();
    const started = gate();
    slow.set("agents.create", started.promise);
    const both = [move({ requestId: "request-same" }), move({ requestId: "request-same" })];
    await vi.waitFor(() => expect(changes).toHaveLength(1));
    expect(await move()).toEqual({ status: "refused", reason: { code: "errors.busy" } });
    started.open();
    const [first, second] = (await Promise.all(both)).map(resultOf);
    expect(second).toEqual(first);
    expect(resultOf(await move({ requestId: "request-same" }))).toEqual(first);
    expect(fake.creates).toHaveLength(1);
  });
});

describe("native continuation", () => {
  it("runs on the plugin's client on Paseo 0.23, the running turn stopped first, where there is no second connection to be had", async () => {
    const { fake, source, move, changes } = start();
    source.status = "running";
    // The pretend host's clock runs in November: an agent it creates now is new, not one that came back.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-11-09T09:00:00Z") });
    expect(resultOf(await move({ target: "claude-alt", stopRunning: true }))).toMatchObject({ route: "native", agentId: "imported-1", archivedSource: true, warnings: [] });
    expect(changes).toEqual(["plugin agents.cancel agent-a", "plugin agents.import ws-1", ...["applyConfig", "applyConfig", "applyConfig", "update", "update"].map((name) => `plugin agents.${name} imported-1`), "plugin agents.archive agent-a"]);
    expect(fake.agents.get("imported-1")).toMatchObject({ workspaceId: "ws-1", cwd: "/work/app", title: "Fix the login bug", model: "vendor/opus-9", currentModeId: "acceptEdits", labels: { [LABEL_CHAIN]: chains()[0]!.id } });
  });

  it("takes the second connection on an older host", async () => {
    const { fake, move } = start(false);
    link = createLink(fake);
    expect(resultOf(await move({ target: "claude-alt" }))).toMatchObject({ route: "native", agentId: "imported-1" });
    expect(link.imports).toHaveLength(1);
    expect(link.calls).toContain("close");
  });

  it.each(HOSTS)("is offered where %s can import: there without a second connection", async (_name, scoped) => {
    const { call } = start(scoped);
    const info = await call(providersRpc, { agentId: "agent-a" });
    expect(info.native).toEqual(scoped ? { available: true, reason: null } : { available: false, reason: { code: "notes.nativeUnavailableHere" } });
    expect(info.routes.find((route) => route.provider === "claude-alt")!.kind).toBe(scoped ? "native" : "handoff");
  });
});

describe("a retry that outlasts its RPC", () => {
  it.each(HOSTS)("is recorded as sent on %s", async (_name, scoped) => {
    const host = start(scoped);
    const { target, input } = await failedHandoff(host);
    const accepted = gate();
    const givenUp = gate();
    host.slow.set("agents.send", accepted.promise);
    host.changes.length = 0;
    const retry = host.call(retryRpc, input, { until: givenUp.promise });
    await vi.waitFor(() => expect(host.changes).toEqual([`plugin agents.send ${target.id}`]));
    givenUp.open();
    await Promise.resolve();
    accepted.open();
    expect(await retry).toMatchObject({ status: "done" });
    expect(target.sends).toHaveLength(2);
    expect(chains()[0]!.deliveries[0]).toMatchObject({ status: "accepted", attempts: [{ status: "sent" }, { status: "sent" }] });
    expect(target.plugin.find((row) => row.kind === ROW_HANDOFF)!.data).toMatchObject({ status: "accepted" });
  });
});

describe("who may move a conversation on Paseo 0.23", () => {
  const except = (name: string) => ["daemon.read", "workspace.read", "workspace.write", "workspace.manage"].filter((permission) => permission !== name);
  it.each<[string, Caller, object]>([
    ["cannot see the agent", { hidden: ["agent-a"] }, { code: "errors.agentOutside" }],
    ["may not work in its workspace", { hidden: ["ws-1"] }, { code: "errors.placeOutside" }],
    ["may not work in its folder", { hidden: ["/work/app"] }, { code: "errors.placeOutside" }],
    ["may only read", { permissions: except("workspace.write") }, { code: "errors.lacksPermission", params: { permissions: "workspace.write" } }],
    ["may not read agents", { permissions: except("workspace.read") }, { code: "errors.lacksPermission", params: { permissions: "workspace.read" } }],
    ["may not read the host", { permissions: except("daemon.read") }, { code: "errors.lacksPermission", params: { permissions: "daemon.read" } }],
  ])("refuses a caller who %s, with the turn still running and nothing written or imported", async (_name, caller, reason) => {
    const { fake, source, move, changes } = start();
    link = createLink(fake);
    source.status = "running";
    for (const target of ["codex-team", "claude-alt"]) expect(await move({ target, stopRunning: true }, caller)).toEqual({ status: "refused", reason });
    expect([source.status, link.calls, changes, chains()]).toEqual(["running", [], [], []]);
  });

  it.each<[string, Caller, object]>([
    ["cannot see the agent it goes to", { hidden: ["TARGET"] }, { code: "errors.agentOutside" }],
    ["may only read", { permissions: except("workspace.write") }, { code: "errors.lacksPermission", params: { permissions: "workspace.write" } }],
  ])("refuses a retry by a caller who %s, and leaves its record alone", async (_name, caller, reason) => {
    const host = start();
    const { target, input } = await failedHandoff(host);
    const before = chains();
    const hidden = caller.hidden?.map((name) => (name === "TARGET" ? target.id : name));
    expect(await host.call(retryRpc, input, { ...caller, ...(hidden ? { hidden } : {}) })).toEqual({ status: "refused", reason });
    expect(target.sends).toHaveLength(1);
    expect(chains()).toEqual(before);
  });

  it("needs no workspace.manage, and nothing outside the conversation's workspace", async () => {
    const { fake, move } = start();
    addAgent(fake, { id: "agent-z", provider: "codex-team", workspaceId: "ws-2", cwd: "/work/other" });
    expect(resultOf(await move({}, { permissions: except("workspace.manage"), hidden: ["agent-z", "ws-2", "/work/other"] }))).toMatchObject({ archivedSource: true });
  });

  it.each(["handler_error", "terminal_worker_incompatible"])("takes a host that cannot list terminals (%s) as allowed", async (code) => {
    const { move, broken } = start();
    broken.set("terminals.list", code);
    expect(resultOf(await move())).toMatchObject({ archivedSource: true });
  });

  it("refuses when the host does not answer, inside the time an RPC has", async () => {
    const { move, slow, changes } = start();
    slow.set("terminals.list", new Promise(() => undefined));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const answer = move();
    await vi.advanceTimersByTimeAsync(8000);
    expect(await answer).toEqual({ status: "refused", reason: { code: "errors.agentUnreadable", params: { error: "Paseo did not answer in time" } } });
    expect(changes).toEqual([]);
  });

  it("neither refuses nor holds up a move for a list of agents that is long or fails", async () => {
    const long = start();
    link = createLink(long.fake);
    long.slow.set("agents.list", new Promise(() => undefined));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const answer = long.move();
    await vi.advanceTimersByTimeAsync(3000);
    vi.useRealTimers();
    expect(resultOf(await answer)).toMatchObject({ route: "handoff", archivedSource: true });
    const failing = start();
    failing.broken.set("agents.list", "handler_error");
    expect(resultOf(await failing.move())).toMatchObject({ route: "handoff", archivedSource: true });
  });

  it("asks the same for an agent only Paseo's own record still tells about", async () => {
    const id = "agent-stored";
    mkdirSync(join(home, "agents", "work-app"), { recursive: true });
    writeFileSync(join(home, "agents", "work-app", `${id}.json`), JSON.stringify({ id, provider: "claude-main", cwd: "/work/app", workspaceId: "ws-1", persistence: { sessionId: "stored-session" } }));
    const { fake, move, broken, changes } = start();
    say(addAgent(fake, { id, provider: "claude-main" }), user("Fix it"));
    // The record must not stand in for a read the host refused.
    expect(await move({ agentId: id }, { hidden: [id] })).toEqual({ status: "refused", reason: { code: "errors.agentOutside" } });
    // The daemon cannot load the agent, its provider being off.
    broken.set("agents.refresh", "handler_error");
    expect(await move({ agentId: id }, { hidden: ["ws-1"] })).toEqual({ status: "refused", reason: { code: "errors.placeOutside" } });
    expect(changes).toEqual([]);
    expect(resultOf(await move({ agentId: id }))).toMatchObject({ route: "handoff", archivedSource: true });
  });

  it("answers for what is gone as before", async () => {
    const { move, call } = start();
    expect(await move({ agentId: "agent-gone" })).toEqual({ status: "refused", reason: { code: "errors.agentMissing" } });
    expect(await call(retryRpc, { chainId: "chain-gone", deliveryId: "delivery-gone" })).toEqual({ status: "refused", reason: { code: "errors.deliveryMissing" } });
  });
});

describe("agents of the conversation the caller cannot see", () => {
  /** codex-team took the conversation over from an agent on claude-main that is in another workspace now. */
  async function elsewhere(host: Host) {
    const there = resultOf(await host.move());
    Object.assign(host.source, { workspaceId: "ws-2", cwd: "/work/other" });
    say(host.fake.agents.get(there.agentId)!, assistant("Carried on here."));
    host.changes.length = 0;
    return there.agentId;
  }

  it("are not gone back to, messaged or named", async () => {
    const host = start();
    const agentId = await elsewhere(host);
    const output = await host.move({ agentId, target: "claude-main" }, { hidden: ["agent-a", "ws-2", "/work/other"] });
    expect(resultOf(output).route).toBe("handoff");
    expect(JSON.stringify(output)).not.toContain("agent-a");
    expect(host.source.sends).toEqual([]);
    expect(host.changes.filter((change) => change.endsWith("agent-a"))).toEqual([]);
  });

  it("are gone back to by a caller who sees them", async () => {
    const host = start();
    const agentId = await elsewhere(host);
    expect(resultOf(await host.move({ agentId, target: "claude-main" }))).toMatchObject({ route: "switch-back", agentId: "agent-a" });
  });

  it("are not read for the history either", async () => {
    const host = start();
    const agentId = await elsewhere(host);
    // The stretch on agent-a is open again: its agent would be read when the conversation moves on.
    const store = createChainStore(folder());
    const chain = (await store.read(chains()[0]!.id))!;
    Object.assign(chain.visits[0]!, { closedAt: null, firstItem: null, itemCount: 0 });
    await store.write(chain);
    say(host.source, user("SECRET of the other workspace"));
    const result = resultOf(await host.move({ agentId, target: "acp-alpha" }, { hidden: ["agent-a", "ws-2", "/work/other"] }));
    expect(host.fake.agents.get(result.agentId)!.sends[0]!.attachments![0]!.text).not.toContain("SECRET");
    expect(JSON.stringify(result)).not.toContain("agent-a");
  });

  it("do not take over a session they also hold", async () => {
    for (const hidden of [["agent-h", "ws-2", "/work/other"], []]) {
      const { fake, move } = start();
      addAgent(fake, { id: "agent-h", provider: "claude-alt", workspaceId: "ws-2", cwd: "/work/other", persistence: { provider: "claude-alt", sessionId: "agent-a-session" } });
      const output = await move({ target: "claude-alt" }, { hidden });
      if (hidden.length) {
        expect(resultOf(output).route).toBe("handoff");
        expect(JSON.stringify(output)).not.toContain("agent-h");
      } else expect(resultOf(output)).toMatchObject({ route: "native", agentId: "agent-h", reused: true });
      expect(fake.agents.get("agent-h")!.labels?.[LABEL_CHAIN] === undefined).toBe(hidden.length > 0);
    }
  });

  it("keep their sessions: none is imported for a caller who never saw it", async () => {
    for (const hidden of [["agent-a", "ws-2", "/work/other"], []]) {
      const host = start();
      const agentId = await elsewhere(host);
      const output = await host.move({ agentId, target: "claude-alt" }, { hidden });
      expect(resultOf(output).route).toBe(hidden.length ? "handoff" : "native-switch-back");
      expect(host.changes.includes("plugin agents.import ws-1")).toBe(!hidden.length);
      if (hidden.length) expect(JSON.stringify(output)).not.toContain("agent-a");
    }
  });

  it("are not brought back by an import on their provider", async () => {
    for (const hidden of [["agent-a"], []]) {
      const host = start();
      const agentId = resultOf(await host.move({ target: "claude-alt" })).agentId;
      const output = await host.move({ agentId, target: "claude-main" }, { hidden });
      expect(resultOf(output)).toMatchObject(hidden.length ? { route: "handoff", restored: false } : { route: "native", agentId: "agent-a", restored: true });
      expect(host.source.archivedAt === null).toBe(!hidden.length);
      if (hidden.length) expect(JSON.stringify(output)).not.toContain("agent-a");
    }
  });

  it("do not keep a session from a caller who had it on an agent of their own", async () => {
    const host = start();
    const alt = SNAPSHOT.find((entry) => entry.provider === "claude-alt")!;
    host.fake.paseo.providers.snapshot = async () => ({ entries: [...SNAPSHOT, { ...alt, provider: "claude-third" }] });
    host.fake.paseo.config.get = async () => ({ config: { providers: { ...CONFIG, "claude-third": { extends: "claude" } } } });
    const seen = resultOf(await host.move({ target: "claude-alt" })).agentId;
    const here = resultOf(await host.move({ agentId: seen, target: "codex-team" })).agentId;
    expect(resultOf(await host.move({ agentId: here, target: "claude-third" }, { hidden: ["agent-a"] })).route).toBe("native-switch-back");
  });
});
