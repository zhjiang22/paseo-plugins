import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { pathToFileURL } from "node:url";
import type { PaseoApi } from "../server/paseo-types";
import { TokenSessions, tokenSessionId } from "../server/token-session";
import { defaultRoots, providerSource } from "../server/tokens/roots";
import { LocalTokenCallSource } from "../server/tokens/source";
import { TokenStore } from "../server/tokens/store";
import { tokenSnapshotSchema } from "../shared/tokens";

const NOW = Date.parse("2026-10-28T04:00:00Z");
const isoAt = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const jsonl = (rows: unknown[]) => rows.map(row => JSON.stringify(row) + "\n").join("");

async function fixture(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "observatory-antigravity-"));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}

async function writeTranscript(brain: string, convId: string, rows: unknown[]) {
  const logsDir = join(brain, convId, ".system_generated", "logs");
  await mkdir(logsDir, { recursive: true });
  const file = join(logsDir, "transcript.jsonl");
  await writeFile(file, jsonl(rows));
  return file;
}

function createSummaryDb(appDataDir: string, rows: Array<{ id: string; workspaces: string[]; parent?: string }>) {
  const dbPath = join(appDataDir, "conversation_summaries.db");
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    workspace_uris TEXT NOT NULL DEFAULT '[]',
    parent_conversation_id TEXT NOT NULL DEFAULT ''
  )`);
  const insert = db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)");
  for (const row of rows) {
    insert.run(row.id, "PRIVATE_TITLE", JSON.stringify(row.workspaces), row.parent ?? "");
  }
  db.close();
  return dbPath;
}

const snapshot = async (store: TokenStore) => tokenSnapshotSchema.parse(await store.read({ range: "7d", utcOffsetMinutes: 0 }));

test("Antigravity: planner + checkpoint steps, cache-exclusive input, subagent attribution, worktree cwd, partial append, dedupe, restart and privacy", () => fixture(async root => {
  const appDataDir = join(root, "antigravity-cli"), brain = join(appDataDir, "brain"), directory = join(root, "ledger");
  const parentId = "11111111-1111-4111-8111-111111111111";
  const childId = "22222222-2222-4222-8222-222222222222";
  const workDir = resolve("/work/demo-app");
  const worktreeDir = resolve(`/home/me/.gemini/antigravity-cli/worktrees/${parentId}/worker-1`);
  await mkdir(brain, { recursive: true });
  const dbPath = createSummaryDb(appDataDir, [
    { id: parentId, workspaces: [pathToFileURL(workDir).href] },
    { id: childId, workspaces: [pathToFileURL(worktreeDir).href], parent: parentId },
  ]);
  const dbBefore = await readFile(dbPath);

  const parentPath = await writeTranscript(brain, parentId, [
    { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: isoAt(-30_000), content: "PRIVATE_PROMPT" },
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: isoAt(-25_000), model: "gemini-2.5-pro", input_tokens: 1000, cache_read_tokens: 0, output_tokens: 200, thinking: "PRIVATE_THINKING" },
    { step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", created_at: isoAt(-20_000), content: "PRIVATE_TOOL_OUTPUT" },
    { step_index: 3, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", created_at: isoAt(-15_000), input_tokens: 300, cache_read_tokens: 1200, output_tokens: 150 },
  ]);
  await writeTranscript(brain, childId, [
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: isoAt(-18_000), model: "gemini-2.5-flash", input_tokens: 400, cache_read_tokens: 600, output_tokens: 100 },
  ]);
  // Sibling transcript_full.jsonl and scratch jsonl must never be double-counted.
  await writeFile(join(brain, parentId, ".system_generated", "logs", "transcript_full.jsonl"), jsonl([
    { step_index: 99, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: isoAt(-14_000), model: "gemini-2.5-pro", input_tokens: 999999, cache_read_tokens: 0, output_tokens: 999 },
  ]));
  await mkdir(join(brain, parentId, "scratch"), { recursive: true });
  await writeFile(join(brain, parentId, "scratch", "notes.jsonl"), jsonl([
    { step_index: 100, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: isoAt(-13_000), model: "gemini-2.5-pro", input_tokens: 888888, cache_read_tokens: 0, output_tokens: 888 },
  ]));

  let store = new TokenStore({ roots: [{ source: "antigravity", path: brain }], directory, now: () => NOW, poll: false });
  try {
    await store.ready;
    const snap = await snapshot(store);
    assert.deepEqual([snap.totals.calls, snap.totals.input, snap.totals.cacheRead, snap.totals.cacheWrite, snap.totals.output], [3, 1700, 1800, 0, 450]);
    assert.equal(snap.sources.length, 1);
    assert.equal(snap.sources[0]?.key, "antigravity");
    assert.equal(snap.sources[0]?.label, "Antigravity");
    // Child conversation rolls up under parent session, inherits parent workspace instead of temporary worktree dir.
    assert.equal(snap.sessions.length, 1);
    assert.equal(snap.sessions[0]?.sessionId, parentId);
    assert.equal(snap.sessions[0]?.subagentCalls, 1);
    assert.equal(snap.projects.length, 1);
    assert.equal(snap.projects[0]?.label, "demo-app");
    // Checkpoint without explicit model inherits the conversation's active model.
    assert.equal(snap.models.find(m => m.key === "gemini-2.5-pro")?.calls, 2);
    assert.equal(snap.models.find(m => m.key === "gemini-2.5-flash")?.calls, 1);
    // Read-only DB open must never mutate the database file.
    assert.deepEqual(await readFile(dbPath), dbBefore);

    // Per-agent history (execution digest) pulls parent + child subagent calls together.
    const history = new LocalTokenCallSource(store.ingester);
    const parentHistory = await history.callsForSessions([parentId]);
    assert.equal(parentHistory?.source, "antigravity");
    assert.equal(parentHistory?.calls.length, 3);
    assert.equal(parentHistory?.calls.filter(c => c.subagent).length, 1);

    // Partial line append does not count until terminated by newline; duplicate step_index is deduplicated.
    const nextRow = { step_index: 4, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: isoAt(-10_000), model: "gemini-2.5-pro", input_tokens: 500, cache_read_tokens: 1500, output_tokens: 80 };
    await appendFile(parentPath, JSON.stringify(nextRow));
    await store.poll(true);
    assert.equal((await snapshot(store)).totals.calls, 3);
    await appendFile(parentPath, "\n");
    await store.poll(true);
    assert.equal((await snapshot(store)).totals.calls, 4);
    await appendFile(parentPath, jsonl([nextRow]));
    await store.poll(true);
    assert.equal((await snapshot(store)).totals.calls, 4);

    // Restart preserves cursor with zero re-read and keeps private text out of persisted ledger.
    const bytes = store.ingester.diagnostics.bytesRead;
    await store.poll(true);
    assert.equal(store.ingester.diagnostics.bytesRead, bytes);
    await store.close();
    store = new TokenStore({ roots: [{ source: "antigravity", path: brain }], directory, now: () => NOW, poll: false });
    await store.ready;
    assert.equal((await snapshot(store)).totals.calls, 4);
    assert.equal(store.ingester.diagnostics.bytesRead, 0);
    await store.flush();
    const persisted = await readFile(join(directory, "tokens.json"), "utf8");
    for (const secret of ["PRIVATE_PROMPT", "PRIVATE_THINKING", "PRIVATE_TOOL_OUTPUT", "PRIVATE_TITLE"]) {
      assert.ok(!persisted.includes(secret), `ledger must not retain ${secret}`);
    }
  } finally {
    await store.close();
  }
}));

test("Antigravity: works without summary DB and skips symlinked transcripts", () => fixture(async root => {
  const brain = join(root, "brain"), directory = join(root, "ledger");
  const realId = "33333333-3333-4333-8333-333333333333";
  const linkedId = "44444444-4444-4444-8444-444444444444";
  const realPath = await writeTranscript(brain, realId, [
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: isoAt(-5_000), model: "gemini-2.5-pro", input_tokens: 200, cache_read_tokens: 0, output_tokens: 50 },
  ]);
  const linkedDir = join(brain, linkedId, ".system_generated", "logs");
  await mkdir(linkedDir, { recursive: true });
  await symlink(realPath, join(linkedDir, "transcript.jsonl"));

  const store = new TokenStore({ roots: [{ source: "antigravity", path: brain }], directory, now: () => NOW, poll: false });
  try {
    await store.ready;
    const snap = await snapshot(store);
    assert.equal(snap.totals.calls, 1);
    assert.equal(snap.totals.input, 200);
    assert.equal(snap.totals.output, 50);
  } finally {
    await store.close();
  }
}));

test("Antigravity: default root, provider recognition and Paseo plugin sessionId envelope", async () => {
  const roots = defaultRoots({ home: "/home/me", env: {} });
  assert.deepEqual(
    roots.filter(r => r.source === "antigravity").map(r => r.path),
    ["/home/me/.gemini/antigravity-cli/brain"],
  );
  assert.equal(providerSource("antigravity", {}), "antigravity");
  assert.equal(providerSource("custom-agy", { extends: "acp", command: ["agy", "acp"] }), "antigravity");
  assert.equal(providerSource("custom-ag", { extends: "acp", command: ["antigravity", "acp"] }), "antigravity");

  const uuid = "55555555-5555-4555-8555-555555555555";
  assert.equal(tokenSessionId("antigravity", { sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: uuid } })}` }), uuid);
  assert.equal(tokenSessionId("antigravity", { sessionId: uuid }), uuid);
  assert.equal(tokenSessionId("antigravity", { sessionId: 'plugin:{"version":2}' }), null);

  const sessions = new TokenSessions({ home: "/home/me", env: {}, now: () => NOW });
  assert.equal(await sessions.resolve("antigravity", { sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: uuid } })}` }), uuid);
});

test("Antigravity: agents Paseo saved before 0.16.2 keep their envelope's conversationId (COMPAT(antigravityStreamJson))", () => fixture(async root => {
  const uuid = "66666666-6666-4666-8666-666666666666";
  const envelope = (data: unknown, version = 1) => ({ sessionId: `plugin:${JSON.stringify({ version, data })}` });
  const legacy = envelope({ conversationId: uuid });
  assert.equal(tokenSessionId("antigravity", legacy), uuid);
  assert.equal(tokenSessionId("antigravity", envelope({ conversationId: ` ${uuid} ` })), uuid);
  assert.equal(tokenSessionId("antigravity", envelope({ conversationId: "c".repeat(256) })), "c".repeat(256));
  for (const conversationId of ["", "   ", "c".repeat(257), 7, null, {}]) assert.equal(tokenSessionId("antigravity", envelope({ conversationId })), null);
  // `sessionId` is read whenever it is there: it wins over `conversationId`, and a malformed one is not replaced.
  assert.equal(tokenSessionId("antigravity", envelope({ sessionId: "current", conversationId: uuid })), "current");
  assert.equal(tokenSessionId("antigravity", envelope({ sessionId: {}, conversationId: uuid })), null);
  assert.equal(tokenSessionId("antigravity", envelope({ conversationId: uuid }, 2)), null);
  // ZCode keeps reading only `sessionId`.
  assert.equal(tokenSessionId("zcode", legacy), null);

  const paseo = { config: { get: async () => { assert.fail("unnecessary provider read"); } } } as unknown as PaseoApi;
  const sessions = new TokenSessions({ home: "/home/me", env: {}, now: () => NOW });
  assert.equal(await sessions.resolve("antigravity", legacy, paseo), uuid);
  assert.equal(await sessions.resolve("zcode", legacy), null);

  // The legacy agent's conversation is its session on the Token page, not an unmatched one.
  const brain = join(root, "brain");
  await writeTranscript(brain, uuid, [
    { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: isoAt(-5_000), model: "gemini-3-pro", input_tokens: 120, cache_read_tokens: 80, output_tokens: 40 },
  ]);
  const agent = { id: "legacy-agy", cwd: "/work/demo-app", createdAt: isoAt(-60_000), provider: "antigravity", status: "idle", persistence: legacy };
  const host = { ...paseo, agents: { list: async () => ({ entries: [{ agent }], pageInfo: { hasMore: false } }) } } as unknown as PaseoApi;
  const store = new TokenStore({ roots: [{ source: "antigravity", path: brain }], directory: join(root, "ledger"), now: () => NOW, poll: false });
  try {
    await store.ready;
    const snap = tokenSnapshotSchema.parse(await store.read({ range: "7d", utcOffsetMinutes: 0 }, host));
    assert.deepEqual(snap.sessions.map(session => [session.sessionId, session.agentId]), [[uuid, "legacy-agy"]]);
    assert.deepEqual(snap.providers?.map(row => [row.key, row.calls]), [["antigravity", 1]]);
  } finally {
    await store.close();
  }
}));
