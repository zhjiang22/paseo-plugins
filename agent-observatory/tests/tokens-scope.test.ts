import assert from "node:assert/strict";
import test from "node:test";
import type { Scope } from "../server/caller-access";
import type { StatsDirectoryAgent } from "../server/stats-types";
import { addCall, emptyData, noteThread } from "../server/tokens/data";
import { buildTokenLive } from "../server/tokens/live";
import { tokensInScope } from "../server/tokens/scope";
import { buildTokenSnapshot } from "../server/tokens/snapshot";
import { DAY, HOUR, type LedgerCall } from "../server/tokens/types";
import { tokenLiveSchema, tokenSnapshotSchema } from "../shared/tokens";

const NOW = Date.parse("2026-12-29T12:30:00Z");
const call = (key: string, sessionId: string, input: number, extra: Partial<LedgerCall> = {}): LedgerCall => ({ key, source: "codex", sessionId, cwd: "/work", model: "gpt-5", at: NOW - 60_000, start: NOW - 70_000, input, cacheRead: 0, cacheWrite: 0, output: 200, reasoning: 0, subagent: false, ...extra });
const agent = (id: string, sessionId: string | null, createdAt = "2026-12-29T00:00:00Z") => ({ id, sessionId, createdAt, title: `title-${id}`, provider: "codex", cwd: `/work/${id}`, projectKey: id, projectName: id }) as StatsDirectoryAgent;
const only = (...ids: string[]): Scope => ({ has: id => ids.includes(id), key: ids.join() });
const coverage = { earliestAt: null, latestAt: null, backfill: { done: true, files: 0, filesDone: 0, bytes: 0, bytesDone: 0 }, roots: [] };
const snapshot = (cut: ReturnType<typeof tokensInScope>, range: "7d" | "90d" = "7d") => tokenSnapshotSchema.parse(buildTokenSnapshot(cut.data, { range, utcOffsetMinutes: 0 }, NOW, cut.directory, coverage));

test("a provider session is counted for whoever may see its Agent, subagent threads included; the rest is nobody's", () => {
  const data = emptyData(), directory = { loaded: true, agents: [agent("mine", "log-mine"), agent("other", "log-other"), agent("bare", null)] };
  for (const item of [call("a", "log-mine", 1), call("b", "log-mine", 2, { model: "gpt-6", at: NOW - 2 * HOUR, start: null }), call("c", "thread", 4), call("d", "log-other", 8), call("e", "terminal", 16), call("f", "log-mine", 32, { at: NOW - 95 * DAY, start: null })]) addCall(data, item, null, NOW);
  noteThread(data, "thread", "log-mine");
  const mine = snapshot(tokensInScope(data, directory, only("mine", "bare")));
  assert.equal(mine.totals.input, 7); assert.equal(mine.totals.calls, 3); assert.equal(mine.allTime.input, 7, "calls older than 91 days are not kept per session");
  assert.deepEqual(mine.models.map(row => [row.key, row.input]).sort(), [["gpt-5", 5], ["gpt-6", 2]]);
  assert.deepEqual(mine.sessions.map(row => [row.sessionId, row.agentId, row.input, row.subagentCalls]), [["log-mine", "mine", 7, 1]]);
  assert.doesNotMatch(JSON.stringify(mine), /other|terminal/);
  const live = tokenLiveSchema.parse(buildTokenLive(tokensInScope(data, directory, only("mine"), NOW - 2 * DAY).data, { windowMinutes: 30, utcOffsetMinutes: 0, detail: "full" }, NOW, directory));
  assert.equal(live.today.total, 7 + 3 * 200); assert.equal(live.calls.reduce((sum, value) => sum + value, 0), 2); assert.deepEqual(live.agents.map(row => row.sessionId), ["log-mine"]);
  // The ledger itself is as it was.
  assert.equal(data.sessionHours.size, 5); assert.equal([...data.hours.values()].reduce((sum, row) => sum + row.input, 0), 31);
});

test("of several Agents with one provider session the newest has it, seen or not", () => {
  const data = emptyData(); addCall(data, call("a", "shared", 5), null, NOW);
  const directory = { loaded: true, agents: [agent("old", "shared", "2026-12-01T00:00:00Z"), agent("new", "shared", "2026-12-20T00:00:00Z")] };
  assert.equal(snapshot(tokensInScope(data, directory, only("new"))).totals.input, 5);
  assert.equal(snapshot(tokensInScope(data, directory, only("old"))).totals.input, 0, "it may hold calls of an Agent they cannot see");
});
