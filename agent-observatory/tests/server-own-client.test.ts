import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import type { PaseoApi } from "../server/paseo-types";
import { alertSettings, defaultAlertSettings } from "../shared/alerts";
import { getAttention, type AttentionResponse } from "../shared/attention";
import { getBackground, type BackgroundAgent } from "../shared/background";
import { getStats } from "../shared/stats";
import { getTelemetry } from "../shared/telemetry";
import { getTokenLive } from "../shared/tokens";
import { pluginHost, sessionsDaemon } from "./caller-host";

// The whole server entry on a fake Paseo 0.23, in a home of its own: what runs without a call must not use the client of one.
const home = mkdtempSync(join(tmpdir(), "obs-own-client-"));
Object.assign(process.env, { HOME: home, PASEO_HOME: join(home, ".paseo"), XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"), XDG_CACHE_HOME: join(home, "cache") });
after(() => rmSync(home, { recursive: true, force: true }));

const at = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();
const finished = (id: string) => ({ id, title: id, provider: "fake", cwd: `/work/${id}`, labels: {}, status: "idle", workspaceId: `ws-${id}`, createdAt: at(-60), updatedAt: at(0), lastUserMessageAt: at(-30),
  requiresAttention: true, attentionReason: "finished", attentionTimestamp: at(0) });

/** The plugin's session with the host, for the raw requests: `assigned` lists the workspaces it was asked to label, `subagents` is what it lists. */
function hostSession() {
  const assigned: string[] = [], subagents: Array<Record<string, unknown>> = [], previous = process.send;
  process.send = ((message: { type?: string; data?: string }) => {
    if (message.type !== "paseo_frame") return true;
    const request = JSON.parse(message.data!).message as { type: string; requestId: string; workspaceId?: string; assigned?: boolean };
    if (request.type === "workspace.label.assignment.set.request" && request.assigned) assigned.push(request.workspaceId!);
    const reply = { type: request.type.replace(/request$/, "response"), payload: { requestId: request.requestId, labels: [], subagents, affectedWorkspaceCount: 0 } };
    setImmediate(() => process.emit("message", { type: "paseo_frame", isBinary: false, data: JSON.stringify({ type: "session", message: reply }) }, undefined));
    return true;
  }) as typeof process.send;
  return { assigned, subagents, restore() { process.send = previous; } };
}
async function plugin(daemon: ReturnType<typeof sessionsDaemon>, own: PaseoApi | undefined, settings: Record<string, unknown> = {}) {
  const { default: contribute } = await import("../index.server");
  const host = pluginHost(own), session = hostSession();
  Object.assign(host.server, { registerSettings: ({ id }: { id: string }) => ({ read: async () => id in settings ? { status: "ready", values: settings[id] } : { status: "missing" }, subscribe: () => () => {} }) });
  const stop = contribute(host.server) as () => Promise<void>;
  return { ...session, call: <T>(contract: { name: string }, input: unknown = {}) => host.call<T>(contract, input, daemon.paseo, { sessionId: "app" }), async stop() { await stop(); session.restore(); } };
}
async function until(check: () => boolean | Promise<boolean>, ms: number) { const end = Date.now() + ms; while (Date.now() < end) { if (await check()) return true; await new Promise(resolve => setTimeout(resolve, 25)); } return false; }
const labelled = { [alertSettings.id]: { ...defaultAlertSettings, sidebarLabels: true } };

test("同步到侧栏标签 needs no app, and still follows the sessions after one asked something and left", async () => {
  const daemon = sessionsDaemon(finished("one")), { assigned, call, stop } = await plugin(daemon, daemon.paseo, labelled);
  try {
    assert.ok(await until(() => assigned.includes("ws-one"), 5_000), "no call was made yet");
    const badge = await call<AttentionResponse>(getAttention);
    assert.equal(badge.mode === "full" && badge.count, 1);
    daemon.change(finished("two"));
    assert.ok(await until(() => assigned.includes("ws-two"), 6_000));
  } finally { await stop(); }
});

for (const [name, contract, input] of [["telemetry", getTelemetry, {}], ["statistics", getStats, { range: "7d", utcOffsetMinutes: 0 }]] as const)
  test(`后台执行中 follows the subagents when a read of the ${name} was the first call`, async () => {
    const daemon = sessionsDaemon(finished("one")), { call, stop, subagents } = await plugin(daemon, daemon.paseo);
    try {
      await call(contract, input);
      subagents.push({ id: "task", parentAgentId: "one", status: "running", description: "dig", createdAt: at(0), updatedAt: at(0) });
      daemon.emit({ type: "agent.provider_subagents.update", payload: { kind: "upsert", subagent: subagents[0] } });
      assert.deepEqual((await call<{ agents: BackgroundAgent[] }>(getBackground)).agents.map(agent => agent.agentId), ["one"]);
    } finally { await stop(); }
  });

/** Every list takes a while, as on a host with many sessions; `walks` counts the walks over all of them, archived ones too. */
function slowly(daemon: ReturnType<typeof sessionsDaemon>) {
  const list = daemon.paseo.agents.list, count = { walks: 0 };
  daemon.paseo.agents.list = (async options => { if (options?.filter?.includeArchived) count.walks++; await new Promise(resolve => setTimeout(resolve, 40)); return list(options); }) as typeof list;
  return count;
}
const zone = { utcOffsetMinutes: 0, timeZone: "UTC" };
for (const [name, contract, input] of [["telemetry", getTelemetry, {}], ["the Token page's live view", getTokenLive, { windowMinutes: 30, detail: "full", ...zone }]] as const)
  test(`statistics have the sessions right after a read of ${name}`, async () => {
    const daemon = sessionsDaemon(finished("one")), { call, stop } = await plugin(daemon, daemon.paseo);
    slowly(daemon);
    try {
      await call(contract, input);
      const stats = await call<{ projects: Array<{ label: string }> }>(getStats, { range: "7d", ...zone });
      assert.deepEqual(stats.projects.map(project => project.label), ["one"]);
    } finally { await stop(); }
  });

test("an older host: a telemetry read still has the missed replies looked for", async () => {
  const daemon = sessionsDaemon(finished("one")), { call, stop } = await plugin(daemon, undefined), count = slowly(daemon);
  try { await call(getTelemetry); assert.ok(await until(() => count.walks === 1, 2_000)); } finally { await stop(); }
});

test("an older host: labels start with the first call and follow from there", async () => {
  const daemon = sessionsDaemon(finished("one")), { assigned, call, stop } = await plugin(daemon, undefined, labelled);
  try {
    await call(getAttention); assert.ok(await until(() => assigned.includes("ws-one"), 5_000));
    daemon.change(finished("two")); assert.ok(await until(() => assigned.includes("ws-two"), 6_000));
  } finally { await stop(); }
});
