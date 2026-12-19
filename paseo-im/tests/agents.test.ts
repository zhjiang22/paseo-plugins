#!/usr/bin/env node
/** 关联聊天恢复：closed 会话通过 reload 重新打开，归档会话不尝试恢复。 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { refreshLinkedAgent, type Agent } from "../server/agents.ts";
import { UserFacingError } from "../shared/errors.ts";

type Snapshot = { agent: { status: "idle" | "closed"; archivedAt: string | null } };

function snapshot(status: Snapshot["agent"]["status"], archivedAt: string | null = null): Snapshot {
  return { agent: { status, archivedAt } };
}

function stubAgent(input: {
  initial: Snapshot;
  reloaded?: Snapshot | null | Error;
}) {
  const calls = { refresh: 0, reload: 0, timeline: 0 };
  const agent = {
    async refresh(): Promise<Snapshot> {
      calls.refresh += 1;
      return input.initial;
    },
    async reload(): Promise<Snapshot | null> {
      calls.reload += 1;
      if (input.reloaded instanceof Error) throw input.reloaded;
      return input.reloaded ?? null;
    },
    timeline: {
      async refetch() {
        calls.timeline += 1;
        return { error: null, entries: [] };
      },
    },
  } as unknown as Agent;
  return { agent, calls };
}

describe("refreshLinkedAgent", () => {
  it("closed 会话通过 reload 恢复并返回刷新后的快照", async () => {
    const reloaded = snapshot("idle");
    const { agent, calls } = stubAgent({ initial: snapshot("closed"), reloaded });
    const result = await refreshLinkedAgent(agent);
    assert.equal(result, reloaded);
    assert.deepEqual({ reload: calls.reload, timeline: calls.timeline }, { reload: 1, timeline: 0 });
  });

  it("idle 会话不触发 reload", async () => {
    const initial = snapshot("idle");
    const { agent, calls } = stubAgent({ initial });
    assert.equal(await refreshLinkedAgent(agent), initial);
    assert.equal(calls.reload, 0);
  });

  it("已归档会话即使 closed 也不尝试恢复", async () => {
    const initial = snapshot("closed", "2026-12-16T00:00:00.000Z");
    const { agent, calls } = stubAgent({ initial });
    assert.equal(await refreshLinkedAgent(agent), initial);
    assert.equal(calls.reload, 0);
  });

  it("reload 失败时抛出带原因的用户错误", async () => {
    const { agent } = stubAgent({
      initial: snapshot("closed"),
      reloaded: new Error("provider unavailable"),
    });
    await assert.rejects(refreshLinkedAgent(agent), (error: unknown) => {
      assert.ok(error instanceof UserFacingError);
      assert.match(error.message, /provider unavailable/);
      return true;
    });
  });
});
