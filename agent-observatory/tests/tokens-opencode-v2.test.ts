import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { StatsDirectory } from "../server/stats-directory";
import { MAX_THREADS, noteThread } from "../server/tokens/data";
import { nativeDirectory, SESSION_MESSAGE_BATCH } from "../server/tokens/opencode-db";
import { buildTokenSnapshot } from "../server/tokens/snapshot";
import { LocalTokenCallSource } from "../server/tokens/source";
import { TokenStore } from "../server/tokens/store";
import { DAY, type LedgerCall } from "../server/tokens/types";
import type { TokenSource } from "../shared/tokens";
import { OpencodeDatabase, usage, type Usage } from "./opencode-fixture";

// OpenCode 2 writes `session_v2` and `session_message` in the same opencode.db. The databases here have the tables and rows
// upstream's code writes (./opencode-fixture), never a real user's.
const NOW = Date.parse("2026-12-20T12:00:00Z");
const total = (tokens: Usage) => tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write;

class Host {
  now = NOW; store!: TokenStore; counted: LedgerCall[] = [];
  private readonly databases: OpencodeDatabase[] = [];
  constructor(readonly root: string, readonly source: TokenSource) {}
  /** The plugin starting on whatever ledger is saved. */
  async start(): Promise<TokenStore> {
    this.store = new TokenStore({ directory: join(this.root, "ledger"), roots: [{ source: this.source, path: this.root }], now: () => this.now, poll: false });
    await this.store.ready; return this.store;
  }
  async restart(): Promise<TokenStore> { await this.store.close(); return this.start(); }
  open(kind: "1.x" | "2.x" | "existing", name = "opencode.db"): OpencodeDatabase { const db = new OpencodeDatabase(join(this.root, name), this.now, kind); this.databases.push(db); return db; }
  get calls(): number { return this.sum("calls"); }
  get tokens(): number { return this.sum("input") + this.sum("cacheWrite") + this.sum("cacheRead") + this.sum("output"); }
  private sum(key: "calls" | "input" | "cacheWrite" | "cacheRead" | "output"): number { return [...this.store.data.hours.values(), ...this.store.data.days.values()].reduce((sum, row) => sum + row[key], 0); }
  get error(): string | null { return this.store.ingester.roots[0]!.error; }
  /** The ledger's session hours: session, working directory, model, calls. */
  rows(): Array<[string, string, string | null, number]> { return [...this.store.data.sessionHours.values()].map(row => [row.sessionId, row.cwd, row.model, row.calls] as [string, string, string | null, number]).sort((a, b) => a.join().localeCompare(b.join())); }
  snapshot() { return buildTokenSnapshot(this.store.data, { range: "7d", utcOffsetMinutes: 0 }, this.now, new StatsDirectory(), this.store.coverage()); }
  async close(): Promise<void> { for (const db of this.databases) try { db.close(); } catch { /* closed by the test */ } await this.store?.close(); }
}
const opencode = (name: string, run: (host: Host) => Promise<void>, source: TokenSource = "opencode") => test(name, async () => {
  const host = new Host(await mkdtemp(join(tmpdir(), "tokens-opencode2-")), source);
  try { await run(host); } finally { await host.close(); await rm(host.root, { recursive: true, force: true }); }
});

opencode("OpenCode 2: a database without the 1.x tables counts its steps, with the cache and reasoning split, times and model", async host => {
  const db = host.open("2.x");
  db.session("ses_a", { directory: "/repo/app" });
  db.others("ses_a", 3);
  db.assistant("msg_a", "ses_a", usage(3_587, 256, 733, 50_096, 120), { created: NOW - 9_000, completed: NOW - 8_000, model: "big-model" });
  db.assistant("msg_zero", "ses_a", usage(0, 0)); // aborted before anything was spent
  db.assistant("msg_cut", "ses_a"); db.finish("msg_cut", null); // interrupted: completed, but no tokens
  await host.start();
  assert.equal(host.error, null);
  assert.deepEqual([...host.store.data.recent.values()].map(({ key: _, ...call }) => call), [{ source: "opencode", sessionId: "ses_a", cwd: "/repo/app", model: "big-model",
    at: NOW - 8_000, start: NOW - 9_000, input: 3_587, cacheWrite: 120, cacheRead: 50_096, output: 989, reasoning: 733, subagent: false }]);
  // 复盘 reads the same session on demand.
  const history = await new LocalTokenCallSource(host.store.ingester).callsForSessions(["ses_a"]);
  assert.deepEqual([history?.source, history?.calls.map(call => call.output)], ["opencode", [989]]);
  const read = () => host.store.read({ range: "7d", utcOffsetMinutes: 0 }), before = (await read()).revision;
  await host.store.poll(true); await host.store.poll(true);
  assert.deepEqual([host.calls, (await read()).revision], [1, before], "an unchanged database moves nothing");
});

// 1. A message in both the old and the new tables counts once.
opencode("OpenCode 2 upgrade: messages counted from the 1.x tables do not count again, in the same run or after a restart", async host => {
  const db = host.open("1.x");
  db.v1Session("ses_old");
  db.v1Assistant("msg_1", "ses_old", usage(100, 10), { completed: NOW - 60_000 });
  db.v1Assistant("msg_2", "ses_old", usage(200, 20), { completed: NOW - 50_000, updated: NOW - 1_000 });
  await host.start();
  assert.deepEqual([host.calls, host.tokens], [2, 330]);
  db.upgrade(); await host.store.poll(true);
  assert.equal(host.error, null, "the 2.x tables exist, still empty");
  db.migrate("ses_old");
  db.assistant("msg_3", "ses_old", usage(300, 30));
  await host.store.poll(true);
  assert.deepEqual([host.calls, host.tokens], [3, 660], "only the new step is added");
  await host.restart(); await host.store.poll(true);
  assert.deepEqual([host.calls, host.tokens], [3, 660]);
});
opencode("OpenCode 2 upgrade while the plugin was off: an existing ledger takes only what is new", async host => {
  const db = host.open("1.x");
  db.v1Session("ses_old");
  for (let index = 0; index < 5; index++) db.v1Assistant(`msg_${index}`, "ses_old", usage(100, 10), { completed: NOW - 60_000 + index });
  await host.start(); await host.store.close();
  db.upgrade(); db.migrate("ses_old"); db.session("ses_new"); db.assistant("msg_new", "ses_new", usage(7, 1));
  await host.start(); await host.store.poll(true);
  assert.deepEqual([host.calls, host.tokens], [6, 558]);
});
opencode("OpenCode 2: a message counts once when the new table is read before the old one has it", async host => {
  const db = host.open("1.x");
  db.v1Session("ses_a"); db.upgrade(); db.migrate("ses_a");
  db.assistant("msg_both", "ses_a", usage(100, 10), { completed: NOW - 2_000 });
  await host.start();
  assert.deepEqual([host.calls, host.tokens], [1, 110]);
  db.v1Assistant("msg_both", "ses_a", usage(100, 10), { completed: NOW - 2_000 });
  await host.store.poll(true); await host.restart(); await host.store.poll(true);
  assert.deepEqual([host.calls, host.tokens], [1, 110]);
});
opencode("OpenCode 2 upgrade: a copied message keeps its 1.x time, so one older than the dedupe window never counts again as recent", async host => {
  // The 1.1 → 1.2 import stamped every old message's row with the day it ran, and the 2.x copy takes that for its `completed`.
  const db = host.open("1.x"), old = NOW - 100 * DAY;
  db.v1Session("ses_old");
  db.v1Assistant("msg_old", "ses_old", usage(100, 10), { completed: old, updated: NOW - 5 * DAY });
  await host.start(); await host.store.poll(true); // past the first import, keys older than 60 days are dropped
  db.upgrade(); db.migrate("ses_old");
  await host.store.poll(true); await host.restart(); await host.store.poll(true);
  assert.deepEqual([host.calls, host.store.data.latestAt], [1, old]);
  // A new ledger that finds both tables dates it the same.
  await host.store.close(); await rm(join(host.root, "ledger"), { recursive: true });
  await host.start();
  assert.deepEqual([host.calls, host.store.data.latestAt], [1, old]);
});
opencode("OpenCode 2: sessions an earlier plugin version could not see count in full, past the dedupe window, and only once", async host => {
  const db = host.open("1.x");
  db.v1Session("ses_old"); db.v1Assistant("msg_old", "ses_old", usage(1, 0), { completed: NOW - 95 * DAY });
  await host.start(); await host.store.poll(true);
  db.upgrade(); db.migrate("ses_old"); db.session("ses_new", { created: NOW - 90 * DAY });
  for (let index = 0; index < 700; index++) db.assistant(`msg_new_${index}`, "ses_new", usage(10, 0), { completed: NOW - 80 * DAY + index * 1000 });
  // As the ledger of a version that only knew the 1.x tables.
  for (const file of host.store.ingester.files.values()) delete file.state.opencode;
  await host.restart();
  assert.deepEqual([host.calls, host.tokens], [701, 7_001]);
  for (let round = 0; round < 2; round++) { await host.store.poll(true); await host.restart(); }
  assert.deepEqual([host.calls, host.tokens], [701, 7_001], "the look-back window reads some of them again; their keys are long pruned");
});
opencode("OpenCode 2 upgrade: with the 1.x tables gone before the first read, what the ledger counted from them does not count again", async host => {
  const db = host.open("1.x"), old = NOW - 100 * DAY;
  db.v1Session("ses_old"); db.v1Assistant("msg_old", "ses_old", usage(100, 10), { completed: old }); db.v1Assistant("msg_recent", "ses_old", usage(10, 1));
  await host.start(); await host.store.poll(true);
  db.upgrade(); db.migrate("ses_old"); db.db.exec("PRAGMA foreign_keys = OFF; DROP TABLE part; DROP TABLE message; DROP TABLE session");
  db.assistant("msg_new", "ses_old", usage(1, 0));
  await host.store.poll(true); await host.restart(); await host.store.poll(true);
  assert.deepEqual([host.calls, host.tokens, host.error], [3, 122, null]);
});
opencode("OpenCode 2: what a fork copied from its source session under new ids does not count again", async host => {
  const db = host.open("2.x");
  db.session("ses_a", { created: NOW - DAY });
  db.assistant("msg_a", "ses_a", usage(100, 10), { completed: NOW - 60_000 });
  db.compaction("msg_c", "ses_a", NOW - 50_000); db.endCompaction("msg_c", "completed", usage(40, 4), NOW - 45_000);
  db.fork("ses_a", "ses_fork", NOW - 30_000);
  db.assistant("msg_f", "ses_fork", usage(5, 1), { created: NOW - 20_000, completed: NOW - 10_000 });
  db.fork("ses_fork", "ses_fork2", NOW - 5_000);
  await host.start(); await host.store.poll(true);
  assert.deepEqual([host.calls, host.tokens], [3, 160], "the source's two calls and the fork's own");
});

// 2. A row inserted before its usage is known counts once it completes.
opencode("OpenCode 2: a step that ends after the poll first saw it counts once, however many rows were written since, and across a restart", async host => {
  const db = host.open("2.x");
  db.session("ses_main"); db.session("ses_busy");
  db.assistant("msg_near", "ses_main"); db.assistant("msg_far", "ses_busy");
  await host.start();
  assert.equal(host.calls, 0);
  db.finish("msg_near", usage(10, 1)); await host.store.poll(true);
  assert.deepEqual([host.calls, host.tokens], [1, 11]);
  db.others("ses_busy", 2_000); await host.store.poll(true); await host.restart();
  db.finish("msg_far", usage(20, 2)); await host.store.poll(true);
  assert.deepEqual([host.calls, host.tokens], [2, 33], "2,000 newer rows are far past the look-back window");
  await host.store.poll(true); await host.restart(); await host.store.poll(true);
  assert.deepEqual([host.calls, host.tokens], [2, 33]);
  assert.deepEqual([...host.store.ingester.files.values()][0]!.state.opencode!.open, [], "a finished row is no longer looked for");
});
opencode("OpenCode 2: rowids handed out again after the newest rows are deleted hide no new row", async host => {
  const db = host.open("2.x");
  db.session("ses_gone"); db.session("ses_kept");
  db.assistant("msg_kept", "ses_kept", usage(1, 0)); db.others("ses_kept", 700); db.others("ses_gone", 900);
  await host.start(); await host.store.close();
  // While the plugin is off: the newest session is deleted, and more rows than it had take its rowids.
  db.run("DELETE FROM session_v2 WHERE id = 'ses_gone'");
  db.assistant("msg_new", "ses_kept", usage(10, 0)); db.others("ses_kept", 1_200, "msg_more");
  await host.start(); await host.store.poll(true);
  assert.deepEqual([host.calls, host.tokens], [2, 11]);
});

// 3. Compactions.
opencode("OpenCode 2: completed and failed compactions count when they end; running ones and ones without tokens do not", async host => {
  const db = host.open("2.x"), ended = NOW - 3_600_000;
  db.session("ses_a", { created: NOW - DAY });
  db.compaction("msg_done", "ses_a", ended - 20_000); db.endCompaction("msg_done", "completed", usage(100, 10, 5, 1_000, 50), ended);
  db.compaction("msg_failed", "ses_a", ended - 20_000); db.endCompaction("msg_failed", "failed", usage(200, 20), ended);
  db.compaction("msg_empty", "ses_a"); db.endCompaction("msg_empty", "completed", null);
  db.compaction("msg_refused", "ses_a"); db.endCompaction("msg_refused", "failed", null);
  db.compaction("msg_running", "ses_a");
  await host.start();
  assert.deepEqual([host.calls, host.tokens], [2, 1_165 + 220]);
  assert.deepEqual([...host.store.data.sessions.values()].map(row => [row.lastAt, { ...row.models }]), [[ended, { "summary-model": 1, unknown: 1 }]], "a failed one names no model");
  db.others("ses_a", 800); await host.store.poll(true);
  db.endCompaction("msg_running", "failed", usage(7, 0)); await host.store.poll(true); await host.store.poll(true);
  assert.deepEqual([host.calls, host.tokens], [3, 1_392]);
});
opencode("OpenCode 2 upgrade: a 1.x compaction counts from its summary message, not from the copied row", async host => {
  const db = host.open("1.x");
  db.v1Session("ses_a"); db.v1Compaction("msg_c", "ses_a", usage(500, 50));
  db.upgrade(); db.migrate("ses_a");
  await host.start(); await host.store.poll(true);
  assert.deepEqual([host.calls, host.tokens], [1, 550]);
});

// 4. Subagent sessions.
opencode("OpenCode: a subagent session's calls show on the session that started it, from either generation's tables", async host => {
  const db = host.open("1.x");
  db.v1Session("ses_v1"); db.v1Session("ses_v1_sub", { parent: "ses_v1" });
  db.v1Assistant("msg_1", "ses_v1", usage(1, 0)); db.v1Assistant("msg_2", "ses_v1_sub", usage(2, 0));
  db.upgrade();
  db.session("ses_v2"); db.session("ses_v2_sub", { parent: "ses_v2" }); db.session("ses_v2_subsub", { parent: "ses_v2_sub" }); db.session("ses_idle", { parent: "ses_v2" });
  db.assistant("msg_3", "ses_v2", usage(4, 0)); db.assistant("msg_4", "ses_v2_sub", usage(8, 0)); db.assistant("msg_5", "ses_v2_subsub", usage(16, 0)); db.assistant("msg_6", "ses_idle");
  await host.start();
  const sessions = () => host.snapshot().sessions.map(row => [row.sessionId, row.calls, row.subagentCalls, row.input]).sort();
  const expected = [["ses_v1", 2, 1, 3], ["ses_v2", 3, 2, 28]];
  assert.deepEqual(sessions(), expected);
  assert.deepEqual([...host.store.data.threads].sort(), [["ses_v1_sub", "ses_v1"], ["ses_v2_sub", "ses_v2"], ["ses_v2_subsub", "ses_v2_sub"]], "a session with nothing counted has no link");
  await host.restart();
  assert.deepEqual(sessions(), expected, "the links are saved with the ledger");
});
opencode("OpenCode: tens of thousands of subagent sessions leave the other sources' links in place", async host => {
  const db = host.open("2.x"), idle = MAX_THREADS + 500, counted = MAX_THREADS + 500;
  db.session("ses_main");
  db.transaction(() => { for (let index = 0; index < idle; index++) db.session(`ses_idle_${index}`, { parent: "ses_main" }); });
  await host.start();
  noteThread(host.store.data, "codex-child", "codex-parent");
  await host.store.poll(true);
  assert.deepEqual([...host.store.data.threads], [["codex-child", "codex-parent"]], "sessions with nothing counted have no link");
  // Every one of these counts; the ledger keeps the newest 5,000 sessions, and only their links.
  db.transaction(() => { for (let index = 0; index < counted; index++) {
    db.session(`ses_sub_${index}`, { parent: "ses_main" });
    db.insert(`msg_${index}`, `ses_sub_${index}`, "assistant", 1, NOW - DAY + index, NOW - DAY + index, { model: { id: "m", providerID: "p" }, content: [], tokens: usage(1, 0), time: { created: NOW - DAY + index, completed: NOW - DAY + index } });
  } });
  await host.store.poll(true);
  assert.equal(host.calls, counted);
  assert.equal(host.store.data.threads.get("codex-child"), "codex-parent");
  const linked = [...host.store.data.threads.keys()].filter(id => id !== "codex-child");
  assert.ok(linked.length > 0 && linked.every(id => host.store.data.sessions.has(`opencode:${id}`)), "every link belongs to a session the ledger holds");
});

// 5. Working directories.
opencode("OpenCode: a working directory comes from the row or its own session, never from an earlier row, table or poll", async host => {
  const db = host.open("1.x");
  db.v1Session("ses_1", { directory: "/one" }); db.v1Session("ses_2", { directory: "/two" }); db.v1Session("ses_3", { directory: "" });
  db.v1Assistant("msg_1", "ses_1", usage(1, 0), { cwd: "/one/packages/web" });
  db.v1Assistant("msg_2", "ses_2", usage(1, 0), { cwd: null });
  db.v1Assistant("msg_3", "ses_3", usage(1, 0), { cwd: null });
  db.v1Assistant("msg_4", "ses_1", usage(1, 0), { cwd: "/one/last" });
  db.upgrade();
  db.session("ses_none", { directory: "" }); db.session("ses_five", { directory: "/five" }); db.session("ses_none2", { directory: "" });
  db.assistant("msg_5", "ses_none", usage(1, 0)); db.assistant("msg_6", "ses_five", usage(1, 0)); db.assistant("msg_7", "ses_none2", usage(1, 0));
  await host.start();
  const expected: Array<[string, string]> = [["ses_1", "/one/last"], ["ses_1", "/one/packages/web"], ["ses_2", "/two"], ["ses_3", ""], ["ses_five", "/five"], ["ses_none", ""], ["ses_none2", ""]];
  const directories = () => [...host.store.data.projectHours.values()].map(row => [row.cwd, row.calls]).sort();
  assert.deepEqual(directories(), [["", 3], ["/five", 1], ["/one/last", 1], ["/one/packages/web", 1], ["/two", 1]]);
  db.assistant("msg_8", "ses_five", usage(1, 0)); await host.store.poll(true);
  // Earlier plugin versions saved the last directory they read with the ledger.
  for (const file of host.store.ingester.files.values()) file.state.cwd = "/stale";
  db.assistant("msg_9", "ses_none2", usage(1, 0)); await host.store.poll(true); await host.restart();
  db.v1Session("ses_late", { directory: "" }); db.v1Assistant("msg_10", "ses_late", usage(1, 0), { cwd: null }); await host.store.poll(true);
  assert.deepEqual(directories(), [["", 5], ["/five", 2], ["/one/last", 1], ["/one/packages/web", 1], ["/two", 1]]);
  for (const [session, directory] of expected.filter(([id]) => id !== "ses_1")) assert.equal(host.store.data.sessions.get(`opencode:${session}`)!.cwd, directory);
});
test("OpenCode: Windows directories are shown with backslashes, as Paseo and 1.x messages write them", () => {
  assert.equal(nativeDirectory("C:/Users/me/app", "win32"), "C:\\Users\\me\\app");
  assert.equal(nativeDirectory("//server/share/app", "win32"), "\\\\server\\share\\app");
  assert.equal(nativeDirectory("/home/me/app", "win32"), "/home/me/app");
  assert.equal(nativeDirectory("/home/me/a:b/c", "linux"), "/home/me/a:b/c");
});

// 6. Every state the database can be in.
opencode("OpenCode 1.x: a database with only the old tables counts as before, its unused session_message left alone", async host => {
  const db = host.open("1.x");
  db.v1Session("ses_a"); db.v1Assistant("msg_a", "ses_a", usage(10, 1));
  db.run("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES ('msg_a', 'ses_a', 'assistant', 1, ?, ?, '{\"tokens\":{\"input\":99}}')", NOW, NOW);
  await host.start(); await host.store.poll(true);
  assert.deepEqual([host.calls, host.tokens, host.error], [1, 11, null]);
});
opencode("OpenCode 2 upgrade: a half-migrated database counts every session once, whatever its state", async host => {
  const db = host.open("1.x");
  for (const id of ["ses_a", "ses_b", "ses_c"]) { db.v1Session(id); db.v1Assistant(`msg_${id}`, id, usage(100, 0)); }
  db.v1Assistant("msg_dead", "ses_b", usage(3, 0), { completed: null }); // 1.x crashed in this one
  db.upgrade(); db.migrate("ses_c");
  await host.start();
  assert.deepEqual([host.calls, host.tokens, host.error], [3, 300, null]);
  db.migrate("ses_b"); await host.store.poll(true);
  db.insert("msg_bad", "ses_b", "assistant", 90, NOW, NOW, "{not json"); db.insert("msg_odd", "ses_b", "assistant", 91, NOW, NOW, "[]"); db.insert("msg_null", "ses_b", "compaction", 92, NOW, NOW, "null");
  db.migrate("ses_a"); db.migrate("ses_c"); // a migration started over writes its rows again
  await host.store.poll(true); await host.restart();
  assert.deepEqual([host.calls, host.tokens, host.error], [3, 300, null]);
  db.finish("msg_dead", usage(3, 0)); await host.store.poll(true);
  assert.deepEqual([host.calls, host.tokens], [4, 303], "2.x settled the step 1.x never finished");
});
opencode("OpenCode 2: a preview's database, `message` beside a renamed `session`, is read", async host => {
  const db = host.open("1.x");
  db.v1Session("ses_a"); db.v1Assistant("msg_a", "ses_a", usage(10, 0), { cwd: null });
  db.upgrade(); db.migrate("ses_a"); db.db.exec("PRAGMA foreign_keys = OFF; DROP TABLE session"); db.assistant("msg_b", "ses_a", usage(1, 0));
  await host.start();
  assert.deepEqual([host.tokens, host.error, host.rows()], [11, null, [["ses_a", "/repo/app", "v1-model", 1], ["ses_a", "/repo/app", "v2-model", 1]]]);
});
opencode("OpenCode 2: a locked database is no error and is read once the lock is gone; one locked for over a minute shows", async host => {
  const db = host.open("2.x");
  db.session("ses_a", { created: NOW - 200 * DAY }); db.assistant("msg_old", "ses_a", usage(5, 0), { completed: NOW - 100 * DAY });
  db.db.exec("PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE");
  await host.start(); await host.store.poll(true);
  assert.deepEqual([host.calls, host.error], [0, null]);
  assert.equal(await new LocalTokenCallSource(host.store.ingester).callsForSessions(["ses_a"]), null);
  assert.equal(host.error, null);
  host.now += 61_000; await host.store.poll(true);
  assert.equal(host.error, "ERR_SQLITE_ERROR");
  db.db.exec("COMMIT"); await host.store.poll(true);
  assert.deepEqual([host.calls, host.tokens, host.error], [1, 5, null], "history past the dedupe window is not lost to the lock");
});
opencode("MiMoCode reads its 1.x-shaped tables as before and never the 2.x ones", async host => {
  const db = host.open("1.x", "mimocode.db");
  db.v1Session("ses_a", { directory: "/a" }); db.v1Session("ses_b", { directory: "/b", parent: "ses_a" });
  db.v1Assistant("msg_a", "ses_a", usage(10, 0), { cwd: "/a" }); db.v1Assistant("msg_b", "ses_b", usage(5, 0), { cwd: null });
  db.upgrade(); db.migrate("ses_a"); db.assistant("msg_new", "ses_a", usage(1_000, 0));
  await host.start(); await host.store.poll(true);
  assert.deepEqual([host.tokens, host.error], [15, null]);
  assert.deepEqual(host.rows().map(row => row.slice(0, 2)), [["ses_a", "/a"], ["ses_b", "/a"]], "a row without a path keeps the last one, as it always did");
  assert.equal(host.store.data.threads.size, 0);
  assert.equal([...host.store.ingester.files.values()][0]!.state.opencode, undefined);
}, "mimo");

// 7. A large first import, and the totals of a database with everything in it.
opencode("OpenCode 2: the event loop turns at least once per batch of the first import, and the totals are the database's", async host => {
  const db = host.open("1.x"), sessions = 60;
  let calls = 0, tokens = 0, seed = 7;
  const next = (limit: number) => (seed = (seed * 48_271) % 2_147_483_647) % limit;
  const spend = (counts: boolean): Usage => { const value = usage(next(5_000), 1 + next(900), next(300), next(90_000), next(2_000)); if (counts) { calls++; tokens += total(value); } return value; };
  db.transaction(() => { for (let index = 0; index < sessions; index++) { db.v1Session(`ses_v1_${index}`); for (let step = 0; step < 20; step++) db.v1Assistant(`msg_v1_${index}_${step}`, `ses_v1_${index}`, spend(true), { completed: NOW - DAY - next(80 * DAY), updated: NOW - next(DAY) }); } });
  db.upgrade();
  for (let index = 0; index < sessions; index += 2) db.migrate(`ses_v1_${index}`);
  db.transaction(() => { for (let index = 0; index < sessions; index++) {
    const id = `ses_v2_${index}`, created = NOW - DAY - next(80 * DAY);
    db.session(id, { created, directory: `/repo/${index % 7}`, ...(index % 3 ? { parent: `ses_v2_${index - index % 3}` } : {}) });
    for (let step = 0; step < 40; step++) {
      const message = `msg_v2_${index}_${step}`, kind = next(10), at = created + step * 60_000;
      if (kind < 2) db.insert(message, id, "user", step, at, at, { text: "…", time: { created: at } });
      else if (kind < 3) { db.insert(message, id, "compaction", step, at, at, { status: "running", time: { created: at } }); if (next(3)) db.endCompaction(message, next(2) ? "completed" : "failed", spend(true), at + 9_000); }
      else { db.insert(message, id, "assistant", step, at, at, { model: { id: `m${kind}`, providerID: "p" }, content: [], time: { created: at } }); if (next(12)) db.finish(message, spend(true), at + 5_000); }
    }
  } });
  for (let index = 0; index < 6; index++) db.fork(`ses_v2_${index * 5}`, `ses_fork_${index}`, NOW - 1_000);
  // Calls the ledger takes between two turns of the event loop.
  let most = 0, last = 0, running = true;
  const watch = () => { const now = host.store?.ingester.diagnostics.calls ?? 0; if (now > 1_200) most = Math.max(most, now - Math.max(last, 1_200)); last = now; if (running) setImmediate(watch); };
  setImmediate(watch);
  await host.start(); running = false;
  assert.deepEqual([host.calls, host.tokens], [calls, tokens]);
  assert.ok(most > 0 && most <= SESSION_MESSAGE_BATCH, `at most one batch between two turns, not ${most}`);
  await host.restart(); await host.store.poll(true);
  assert.deepEqual([host.calls, host.tokens], [calls, tokens]);
});
