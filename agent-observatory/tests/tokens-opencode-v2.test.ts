import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { TokenIngester } from "../server/tokens/ingester";
import { readOpendencodeThreads } from "../server/tokens/opencode-db";
import { LocalTokenCallSource } from "../server/tokens/source";
import { TokenStore } from "../server/tokens/store";
import type { LedgerCall, LogRoot } from "../server/tokens/types";
import { tokenResponseSchema } from "../shared/tokens";

// Fictional data in the shapes OpenCode v2.6.5 writes (session_v2 / session_message tables inside opencode.db;
// values invented). v2 carries the role in the message row's `type` column and the rest in its `data` JSON.
const NOW = Date.parse("2026-10-11T12:00:00Z");

interface OpenCodeTokens { input: number; output: number; reasoning?: number; cache: { read: number; write: number } }
const v2MessageData = (parts: { tokens?: OpenCodeTokens; created?: number; completed?: number | null; agent?: string; model?: string; provider?: string; variant?: string }) => ({
  time: { created: parts.created ?? NOW - 9_000, ...(parts.completed === null ? {} : { completed: parts.completed ?? NOW - 8_000 }), firstToken: parts.created ?? NOW - 9_000, streamed: parts.completed ?? NOW - 8_000 },
  agent: parts.agent ?? "plan",
  model: { id: parts.model ?? "oc-test-model", providerID: parts.provider ?? "opencode-go", variant: parts.variant ?? "high" },
  content: [],
  finish: "tool-calls",
  cost: 0,
  ...(parts.tokens ? { tokens: parts.tokens } : {}),
});

const createV2Tables = (db: DatabaseSync) => {
  db.exec('CREATE TABLE "session_v2" (id text PRIMARY KEY, project_id text, workspace_id text, parent_id text, directory text, title text, model text, time_created integer, time_updated integer)');
  db.exec('CREATE TABLE "session_message" (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL, FOREIGN KEY(session_id) REFERENCES session_v2(id))');
};
/** A real OpenCode 2.6 database keeps the legacy tables beside the v2 ones. */
const createV2Database = (db: DatabaseSync) => { createLegacyTables(db); createV2Tables(db); };
const insertSessionV2 = (db: DatabaseSync, id: string, parent: string | null, directory: string | null) =>
  db.prepare("INSERT INTO session_v2 (id, parent_id, directory) VALUES (?, ?, ?)").run(id, parent, directory);
const insertV2Message = (db: DatabaseSync, id: string, session: string, type: string, data: unknown, seq = 1, timeUpdated = NOW) =>
  db.prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)").run(id, session, type, seq, NOW, timeUpdated, JSON.stringify(data));

// Legacy (v1) tables, for the coexistence case.
const createLegacyTables = (db: DatabaseSync) => {
  db.exec("CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL)");
  db.exec("CREATE TABLE session (id text PRIMARY KEY, parent_id text, directory text NOT NULL)");
};
const legacyMessageData = (parts: { id: string; session: string; cwd: string; model: string; tokens: OpenCodeTokens; created?: number; completed?: number }) => ({
  id: parts.id, parentID: "msg_parent", sessionID: parts.session, role: "assistant", mode: "build", agent: "build",
  path: { cwd: parts.cwd, root: parts.cwd }, tokens: parts.tokens, modelID: parts.model, providerID: "example",
  time: { created: parts.created ?? NOW - 9_000, completed: parts.completed ?? NOW - 8_000 },
});
const insertLegacyMessage = (db: DatabaseSync, id: string, session: string, data: unknown) =>
  db.prepare("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)").run(id, session, NOW, NOW, JSON.stringify(data));

const full = { input: 3_587, output: 256, reasoning: 733, cache: { read: 50_096, write: 120 } };

async function ingest(roots: (root: string) => LogRoot[], run: (root: string, ingester: TokenIngester, calls: Map<string, LedgerCall>) => Promise<void>, onChange?: () => void): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "tokens-opencode-v2-")), calls = new Map<string, LedgerCall>();
  const ingester = new TokenIngester({ roots: roots(root), now: () => NOW, onCall: call => { calls.set(call.key, call); }, onChange });
  try { await run(root, ingester, calls); } finally { await ingester.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
}

test("OpenCode v2: completed assistant rows of session_message count, with the session directory, model and cache split; non-assistant, zero-token and streaming rows do not", () => ingest(root => [{ source: "opencode", path: root }], async (root, ingester, calls) => {
  const db = new DatabaseSync(join(root, "opencode.db"));
  createV2Database(db);
  insertSessionV2(db, "ses_own", null, "/home/me/app");
  insertSessionV2(db, "ses_sub", "ses_own", "/home/me/app");
  insertV2Message(db, "msg_1", "ses_own", "assistant", v2MessageData({ tokens: full }));
  insertV2Message(db, "msg_2", "ses_sub", "assistant", v2MessageData({ tokens: full, created: NOW - 7_000, completed: NOW - 6_000 }), 2);
  // Non-assistant rows (even carrying tokens and a completed time), an all-zero assistant and a streaming assistant are not calls.
  for (const [index, type] of ["user", "idle", "synthetic", "system", "compaction", "model-switched", "agent-switched"].entries()) {
    insertV2Message(db, `msg_t_${index}`, "ses_own", type, v2MessageData({ tokens: full }));
  }
  insertV2Message(db, "msg_x", "ses_own", "assistant", v2MessageData({ tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, completed: NOW - 5_000 }));
  insertV2Message(db, "msg_w", "ses_own", "assistant", v2MessageData({ tokens: full, completed: null }));
  db.close();
  await ingester.backfillAll();
  const rows = [...calls.values()].sort((a, b) => a.at - b.at);
  assert.deepEqual(rows.map(call => [call.source, call.sessionId, call.cwd, call.model, call.input, call.cacheRead, call.cacheWrite, call.output, call.reasoning, call.at, call.start, call.subagent]), [
    ["opencode", "ses_own", "/home/me/app", "oc-test-model", 3_587, 50_096, 120, 989, 733, NOW - 8_000, NOW - 9_000, false],
    ["opencode", "ses_sub", "/home/me/app", "oc-test-model", 3_587, 50_096, 120, 989, 733, NOW - 6_000, NOW - 7_000, true],
  ], "output includes reasoning, the model is data.model.id, the cwd is session_v2.directory, and a session with a parent is a sub-agent's");
  // The digest (复盘) reads the same v2 database through the call source, filtered to the requested session.
  const history = await new LocalTokenCallSource(ingester).callsForSessions(["ses_own"]);
  assert.equal(history?.source, "opencode");
  assert.deepEqual(history?.calls.map(call => [call.output, call.at]), [[989, NOW - 8_000]], "an on-demand recap gets the v2 session's own calls, not its sub-agent's");
}));

test("OpenCode v2: subagent sessions report their parent while reading and in the startup probe", async () => {
  const root = await mkdtemp(join(tmpdir(), "tokens-opencode-v2-threads-"));
  const path = join(root, "opencode.db"), threads = new Map<string, string>();
  let ingester: TokenIngester | null = null;
  try {
    const db = new DatabaseSync(path);
    createV2Database(db);
    insertSessionV2(db, "ses_own", null, "/home/me/app");
    insertSessionV2(db, "ses_sub", "ses_own", "/home/me/app");
    insertSessionV2(db, "ses_grandchild", "ses_sub", "/home/me/app");
    db.prepare("INSERT INTO session (id, parent_id, directory) VALUES (?, ?, ?)").run("ses_legacy_sub", "ses_own", "/home/me/app");
    insertV2Message(db, "msg_own", "ses_own", "assistant", v2MessageData({ tokens: full }));
    insertV2Message(db, "msg_sub", "ses_sub", "assistant", v2MessageData({ tokens: full, created: NOW - 7_000, completed: NOW - 6_000 }), 2);
    db.close();
    ingester = new TokenIngester({ roots: [{ source: "opencode", path: root }], now: () => NOW, onCall: () => {},
      onThread: (child, parent) => { threads.set(child, parent); } });
    await ingester.scan();
    assert.equal(threads.size, 0, "scanning alone reads no session links");
    await ingester.probeThreads();
    const sorted = (map: Map<string, string>) => [...map].sort((a, b) => a[0].localeCompare(b[0]));
    assert.deepEqual(sorted(threads), [["ses_grandchild", "ses_sub"], ["ses_legacy_sub", "ses_own"], ["ses_sub", "ses_own"]]);
    threads.clear();
    await ingester.backfillAll();
    assert.deepEqual([...threads], [["ses_sub", "ses_own"]], "reading the rows reports the child session's parent too");
    const probed = new Map<string, string>();
    readOpendencodeThreads(path, (child, parent) => { probed.set(child, parent); });
    assert.deepEqual(sorted(probed), [["ses_grandchild", "ses_sub"], ["ses_legacy_sub", "ses_own"], ["ses_sub", "ses_own"]]);
  } finally { if (ingester) await ingester.close(); await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

let changes = 0;
test("OpenCode v2: a message completed in place is counted once on re-read; new rows land; unchanged polls emit nothing; a replaced database starts over", () => ingest(root => [{ source: "opencode", path: root }], async (root, ingester, calls) => {
  const path = join(root, "opencode.db");
  let db = new DatabaseSync(path);
  createV2Database(db);
  insertSessionV2(db, "ses_own", null, "/home/me/app");
  insertV2Message(db, "msg_1", "ses_own", "assistant", v2MessageData({ tokens: full }));
  insertV2Message(db, "msg_w", "ses_own", "assistant", v2MessageData({ tokens: full, completed: null }), 2);
  db.close();
  await ingester.backfillAll();
  assert.equal(calls.size, 1);
  db = new DatabaseSync(path);
  db.prepare("UPDATE session_message SET data = ?, time_updated = ? WHERE id = ?").run(JSON.stringify(v2MessageData({ tokens: full, created: NOW - 6_000, completed: NOW - 4_000 })), NOW, "msg_w");
  insertV2Message(db, "msg_2", "ses_own", "assistant", v2MessageData({ tokens: full, created: NOW - 3_000, completed: NOW - 2_000 }), 3);
  db.close();
  await ingester.poll(true);
  assert.deepEqual([...calls.values()].map(call => call.output).sort((a, b) => a - b), [989, 989, 989], "the late completion and the new row count, the re-read first row does not count again");
  const before = calls.size, changesBefore = changes;
  await ingester.poll(true);
  await ingester.poll(true);
  assert.equal(calls.size, before, "unchanged polls emit nothing");
  assert.equal(changes, changesBefore, "unchanged polls do not dirty the ledger");
  // A database replaced whole (its rows deleted and re-created) is read from its first row again; calls are deduplicated by message id.
  db = new DatabaseSync(path);
  db.exec("DELETE FROM session_message");
  db.exec("DELETE FROM session_v2");
  insertSessionV2(db, "ses_own", null, "/home/me/app");
  insertV2Message(db, "msg_3", "ses_own", "assistant", v2MessageData({ tokens: full, created: NOW - 1_000, completed: NOW - 500 }));
  db.close();
  await ingester.poll(true);
  assert.equal(calls.size, 4, "the old calls stand and the replaced database's first row is one more");
  assert.equal([...calls.values()].reduce((sum, call) => sum + call.output, 0), 989 * 4);
}, () => { changes++; }));

test("OpenCode v2: a database holding both legacy and v2 tables counts both sets without duplicates", () => ingest(root => [{ source: "opencode", path: root }], async (root, ingester, calls) => {
  const db = new DatabaseSync(join(root, "opencode.db"));
  createLegacyTables(db);
  createV2Tables(db);
  db.prepare("INSERT INTO session (id, parent_id, directory) VALUES (?, ?, ?)").run("ses_legacy", null, "/home/legacy");
  insertLegacyMessage(db, "msg_legacy", "ses_legacy", legacyMessageData({ id: "msg_legacy", session: "ses_legacy", cwd: "/home/legacy", model: "legacy-model", tokens: full }));
  // Migrated history: the same message id exists in both tables; it must count once.
  insertLegacyMessage(db, "msg_shared", "ses_legacy", legacyMessageData({ id: "msg_shared", session: "ses_legacy", cwd: "/home/legacy", model: "legacy-model",
    tokens: { input: 5, output: 2, reasoning: 1, cache: { read: 1, write: 1 } }, created: NOW - 5_000, completed: NOW - 4_000 }));
  insertSessionV2(db, "ses_v2", null, "/home/me/app");
  insertV2Message(db, "msg_v2", "ses_v2", "assistant", v2MessageData({ tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 7, write: 3 } }, model: "v2-model" }));
  insertV2Message(db, "msg_shared", "ses_v2", "assistant", v2MessageData({ tokens: full, model: "v2-model", created: NOW - 5_000, completed: NOW - 3_999 }));
  db.close();
  await ingester.backfillAll();
  await ingester.poll(true);
  const rows = [...calls.values()].sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  assert.deepEqual(rows.map(call => [call.sessionId, call.cwd, call.model, call.input, call.cacheRead, call.cacheWrite, call.output, call.reasoning]), [
    ["ses_legacy", "/home/legacy", "legacy-model", 3_587, 50_096, 120, 989, 733],
    ["ses_legacy", "/home/legacy", "legacy-model", 5, 1, 1, 3, 1],
    ["ses_v2", "/home/me/app", "v2-model", 100, 7, 3, 25, 5],
  ], "legacy and v2 rows in one database both count; a migrated id appearing in both counts once; a re-read adds no duplicates");
  assert.equal(calls.size, 3);
}));

test("OpenCode v2: an orphan message whose session_v2 row is gone still counts as top-level with an empty cwd", () => ingest(root => [{ source: "opencode", path: root }], async (root, ingester, calls) => {
  const db = new DatabaseSync(join(root, "opencode.db"));
  createV2Database(db);
  db.exec("PRAGMA foreign_keys = OFF"); // a migration can leave a message behind whose session row is gone
  insertV2Message(db, "msg_o", "ses_gone", "assistant", v2MessageData({ tokens: full, created: NOW - 5_000, completed: NOW - 4_000 }));
  db.close();
  await ingester.backfillAll();
  assert.equal(calls.size, 1);
  const call = [...calls.values()][0]!;
  assert.equal(call.sessionId, "ses_gone");
  assert.equal(call.subagent, false, "an orphan v2 message counts as its own top-level session");
  assert.equal(call.cwd, "", "without a session_v2 row there is no directory");
}));

test("OpenCode v2: a database holding only session_v2/session_message counts without legacy tables", () => ingest(root => [{ source: "opencode", path: root }], async (root, ingester, calls) => {
  const db = new DatabaseSync(join(root, "opencode.db"));
  createV2Tables(db);
  insertSessionV2(db, "ses_only_v2", null, "/home/only-v2");
  insertV2Message(db, "msg_only_v2", "ses_only_v2", "assistant", v2MessageData({ tokens: full }));
  db.close();
  await ingester.backfillAll();
  assert.deepEqual([...calls.values()].map(call => [call.sessionId, call.cwd, call.model, call.output]), [["ses_only_v2", "/home/only-v2", "oc-test-model", 989]]);
  assert.deepEqual(ingester.roots.map(item => item.error), [null]);
}));

test("OpenCode v2: more v2 rows than one batch reads are all counted", () => ingest(root => [{ source: "opencode", path: root }], async (root, ingester, calls) => {
  const db = new DatabaseSync(join(root, "opencode.db"));
  createV2Database(db);
  insertSessionV2(db, "ses_own", null, "/home/me/app");
  db.exec("BEGIN");
  for (let index = 0; index < 1_200; index++) {
    const assistant = index % 240 === 0;
    insertV2Message(db, `msg_${index}`, "ses_own", assistant ? "assistant" : "user",
      v2MessageData(assistant ? { tokens: full, created: NOW - 9_000, completed: NOW - 8_000 + index } : { completed: null }), index + 1);
  }
  db.exec("COMMIT");
  db.close();
  await ingester.backfillAll();
  assert.equal(calls.size, 5, "five assistant rows across three batches of 512, each counted once");
  assert.equal([...calls.values()].reduce((sum, call) => sum + call.output, 0), 989 * 5);
}));

test("OpenCode v2: a completed compaction row with usage counts; a non-completed or tokenless compaction does not", () => ingest(root => [{ source: "opencode", path: root }], async (root, ingester, calls) => {
  const db = new DatabaseSync(join(root, "opencode.db"));
  createV2Database(db);
  insertSessionV2(db, "ses_own", null, "/home/me/app");
  const compaction = (parts: { status?: string; tokens?: OpenCodeTokens; created?: number; model?: string }) => ({
    status: parts.status ?? "completed", reason: "auto", summary: "", time: { created: parts.created ?? NOW - 4_000 }, cost: 0,
    ...(parts.model ? { model: { id: parts.model, providerID: "opencode-go", variant: "high" } } : {}), ...(parts.tokens ? { tokens: parts.tokens } : {}),
  });
  insertV2Message(db, "msg_done", "ses_own", "compaction", compaction({ tokens: full, model: "compact-model" }), 1, NOW - 3_900);
  insertV2Message(db, "msg_running", "ses_own", "compaction", compaction({ status: "running", tokens: full, model: "compact-model" }), 2, NOW - 2_000);
  insertV2Message(db, "msg_empty", "ses_own", "compaction", compaction({ created: NOW - 2_000 }), 3, NOW - 1_500);
  db.close();
  await ingester.backfillAll();
  assert.deepEqual([...calls.values()].map(call => [call.sessionId, call.cwd, call.model, call.input, call.output, call.reasoning, call.start, call.at]), [
    ["ses_own", "/home/me/app", "compact-model", 3_587, 989, 733, NOW - 4_000, NOW - 3_900],
  ]);
}));

test("OpenCode v2: Windows drive directories use backslash paths, and a row without a session directory never inherits the previous cwd", () => ingest(root => [{ source: "opencode", path: root }], async (root, ingester, calls) => {
  const db = new DatabaseSync(join(root, "opencode.db"));
  createV2Database(db);
  db.exec("PRAGMA foreign_keys = OFF"); // a migration can leave a message behind whose session row is gone
  insertSessionV2(db, "ses_win", null, "C:/Users/dani/Paseo Main Hub");
  insertV2Message(db, "msg_win", "ses_win", "assistant", v2MessageData({ tokens: full, created: NOW - 9_000, completed: NOW - 8_000 }));
  insertV2Message(db, "msg_orphan", "ses_gone", "assistant", v2MessageData({ tokens: full, created: NOW - 7_000, completed: NOW - 6_000 }));
  insertSessionV2(db, "ses_posix", null, "/home/other");
  insertV2Message(db, "msg_posix", "ses_posix", "assistant", v2MessageData({ tokens: full, created: NOW - 5_000, completed: NOW - 4_000 }));
  db.close();
  await ingester.backfillAll();
  assert.deepEqual([...calls.values()].sort((a, b) => a.at - b.at).map(call => [call.sessionId, call.cwd]), [
    ["ses_win", "C:\\Users\\dani\\Paseo Main Hub"],
    ["ses_gone", ""],
    ["ses_posix", "/home/other"],
  ], "the orphan after an attributed row has an empty cwd, not the previous row's");
}));

test("OpenCode v2: session_message without session_v2 never inherits the legacy cwd", () => ingest(root => [{ source: "opencode", path: root }], async (root, ingester, calls) => {
  const db = new DatabaseSync(join(root, "opencode.db"));
  createLegacyTables(db);
  db.exec("CREATE TABLE session_message (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL)");
  db.prepare("INSERT INTO session (id, parent_id, directory) VALUES (?, ?, ?)").run("ses_legacy", null, "/home/legacy");
  insertLegacyMessage(db, "msg_legacy", "ses_legacy", legacyMessageData({ id: "msg_legacy", session: "ses_legacy", cwd: "/home/legacy", model: "legacy-model", tokens: full }));
  insertV2Message(db, "msg_v2", "ses_v2", "assistant", v2MessageData({ tokens: full, created: NOW - 5_000, completed: NOW - 4_000 }));
  db.close();
  await ingester.backfillAll();
  assert.deepEqual([...calls.values()].sort((a, b) => a.at - b.at).map(call => [call.sessionId, call.cwd, call.model]), [
    ["ses_legacy", "/home/legacy", "legacy-model"],
    ["ses_v2", "", "oc-test-model"],
  ]);
}));

test("OpenCode v2: a smaller replacement database behind the 512-row window resets its watermark and counts its first row", () => ingest(root => [{ source: "opencode", path: root }], async (root, ingester, calls) => {
  const path = join(root, "opencode.db");
  let db = new DatabaseSync(path);
  createV2Database(db);
  insertSessionV2(db, "ses_own", null, "/home/me/app");
  insertV2Message(db, "msg_a", "ses_own", "assistant", v2MessageData({ tokens: full, created: NOW - 9_000, completed: NOW - 8_000 }), 0);
  db.exec("BEGIN");
  for (let index = 0; index < 519; index++) insertV2Message(db, `msg_u_${index}`, "ses_own", "user", v2MessageData({ completed: null }), index + 1);
  insertV2Message(db, "msg_b", "ses_own", "assistant", v2MessageData({ tokens: full, created: NOW - 3_000, completed: NOW - 2_000 }), 520);
  db.exec("COMMIT");
  db.close();
  await ingester.backfillAll();
  assert.equal(calls.size, 2);
  const tracked = [...ingester.files.values()][0]!;
  assert.equal(tracked.state.opencode?.row, 521, "the stored watermark is past the window");
  db = new DatabaseSync(path);
  db.exec("DELETE FROM session_message");
  db.exec("DELETE FROM session_v2");
  insertSessionV2(db, "ses_own", null, "/home/me/app");
  insertV2Message(db, "msg_c", "ses_own", "assistant", v2MessageData({ tokens: full, created: NOW - 1_000, completed: NOW - 500 }), 0);
  db.close();
  await ingester.poll(true);
  assert.equal(calls.size, 3, "the replaced database's first row (below the old watermark minus 512) is counted");
  assert.equal([...calls.values()].reduce((sum, call) => sum + call.output, 0), 989 * 3);
}));

test("OpenCode v2: state.opencode and a Windows-sized inode survive a ledger round trip", async () => {
  const root = await mkdtemp(join(tmpdir(), "tokens-opencode-v2-ledger-")), data = join(root, "data"), logs = join(root, "logs");
  await mkdir(data); await mkdir(logs);
  const db = new DatabaseSync(join(logs, "opencode.db"));
  createV2Tables(db);
  insertSessionV2(db, "ses_own", null, "/home/me/app");
  insertV2Message(db, "msg_1", "ses_own", "assistant", v2MessageData({ tokens: full }));
  db.close();
  const options = { directory: data, roots: [{ source: "opencode" as const, path: logs }], now: () => NOW, poll: false };
  let store: TokenStore | null = null;
  try {
    store = new TokenStore(options); await store.ready; await store.flush();
    const ledger = join(data, "tokens.json");
    const saved = JSON.parse(await readFile(ledger, "utf8"));
    assert.deepEqual(saved.files[0].state.opencode, { row: 1 });
    await store.close();
    store = new TokenStore(options); await store.ready;
    assert.equal(store.ingester.diagnostics.calls, 0, "restored offsets and the v2 cursor avoid reading the call again");
    assert.deepEqual([...store.ingester.files.values()][0]!.state.opencode, { row: 1 });
    await store.close();
    // Windows file ids can exceed Number.MAX_SAFE_INTEGER; restoring such a ledger must not quarantine it.
    const unsafe = JSON.parse(await readFile(ledger, "utf8"));
    unsafe.files[0].ino = 1480558377499046400;
    await writeFile(ledger, JSON.stringify(unsafe));
    store = new TokenStore(options); await store.ready;
    await assert.rejects(readFile(join(data, "tokens.json.corrupt"), "utf8"), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
    const view = tokenResponseSchema.parse(await store.read({ range: "7d", utcOffsetMinutes: 0 }));
    if (view.mode !== "full") throw new Error("full expected");
    assert.equal(view.totals.calls, 1);
  } finally { if (store) await store.close(); await rm(root, { recursive: true, force: true }); }
});
