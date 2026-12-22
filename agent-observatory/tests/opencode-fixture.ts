import { DatabaseSync } from "node:sqlite";

/**
 * OpenCode databases for the token tests, with fictional rows. The table definitions are upstream's
 * (https://github.com/anomalyco/opencode, MIT): the 1.x ones as its migrations up to 1.19 leave them, the 2.x ones from
 * `packages/core/src/database/schema.gen.ts` at v2.6.7. Only the tables the reader and the 1.x upgrade touch are here.
 */
const V1_TABLES = `
  CREATE TABLE project (id text PRIMARY KEY, worktree text NOT NULL, vcs text, name text, icon_url text, icon_color text, time_created integer NOT NULL,
    time_updated integer NOT NULL, time_initialized integer, sandboxes text NOT NULL, commands text, icon_url_override text);
  CREATE TABLE session (id text PRIMARY KEY, project_id text NOT NULL, parent_id text, slug text NOT NULL, directory text NOT NULL, title text NOT NULL,
    version text NOT NULL, share_url text, summary_additions integer, summary_deletions integer, summary_files integer, summary_diffs text, revert text,
    permission text, time_created integer NOT NULL, time_updated integer NOT NULL, time_compacting integer, time_archived integer, workspace_id text,
    path text, agent text, model text, cost real DEFAULT 0 NOT NULL, tokens_input integer DEFAULT 0 NOT NULL, tokens_output integer DEFAULT 0 NOT NULL,
    tokens_reasoning integer DEFAULT 0 NOT NULL, tokens_cache_read integer DEFAULT 0 NOT NULL, tokens_cache_write integer DEFAULT 0 NOT NULL, metadata text,
    CONSTRAINT fk_session_project_id_project_id_fk FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE);
  CREATE TABLE message (id text PRIMARY KEY, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, data text NOT NULL,
    CONSTRAINT fk_message_session_id_session_id_fk FOREIGN KEY (session_id) REFERENCES session(id) ON DELETE CASCADE);
  CREATE TABLE part (id text PRIMARY KEY, message_id text NOT NULL, session_id text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL,
    data text NOT NULL, CONSTRAINT fk_part_message_id_message_id_fk FOREIGN KEY (message_id) REFERENCES message(id) ON DELETE CASCADE);
  CREATE TABLE session_message (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL,
    data text NOT NULL, seq integer NOT NULL, CONSTRAINT fk_session_message_session_id_session_id_fk FOREIGN KEY (session_id) REFERENCES session(id) ON DELETE CASCADE);
  CREATE INDEX message_session_time_created_id_idx ON message (session_id, time_created, id);`;
const V2_SESSION = `
  CREATE TABLE session_v2 (id text PRIMARY KEY, project_id text NOT NULL, workspace_id text, parent_id text, fork_session_id text, fork_boundary text,
    slug text NOT NULL, directory text NOT NULL, path text, title text, version text NOT NULL, share_url text, summary_additions integer,
    summary_deletions integer, summary_files integer, summary_diffs text, metadata text, cost real DEFAULT 0 NOT NULL, tokens_input integer DEFAULT 0 NOT NULL,
    tokens_output integer DEFAULT 0 NOT NULL, tokens_reasoning integer DEFAULT 0 NOT NULL, tokens_cache_read integer DEFAULT 0 NOT NULL,
    tokens_cache_write integer DEFAULT 0 NOT NULL, revert text, permission text, agent text, model text, time_created integer NOT NULL,
    time_updated integer NOT NULL, time_busy integer, time_idle integer, time_viewed integer, idle_outcome text, time_compacting integer,
    time_archived integer, time_suspended integer, resume_attempts integer DEFAULT 0 NOT NULL, doorbell integer DEFAULT false NOT NULL,
    CONSTRAINT fk_session_v2_project_id_project_id_fk FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE);
  CREATE INDEX session_v2_parent_time_updated_idx ON session_v2 (parent_id, time_updated);`;
const V2_MESSAGES = `
  CREATE TABLE session_message (id text PRIMARY KEY, session_id text NOT NULL, type text NOT NULL, seq integer NOT NULL, time_created integer NOT NULL,
    time_updated integer NOT NULL, data text NOT NULL,
    CONSTRAINT fk_session_message_session_id_session_v2_id_fk FOREIGN KEY (session_id) REFERENCES session_v2(id) ON DELETE CASCADE);
  CREATE UNIQUE INDEX session_message_session_seq_idx ON session_message (session_id, seq);
  CREATE INDEX session_message_session_type_seq_idx ON session_message (session_id, type, seq);
  CREATE INDEX session_message_session_time_created_id_idx ON session_message (session_id, time_created, id);
  CREATE INDEX session_message_time_created_idx ON session_message (time_created);`;

export interface Usage { input: number; output: number; reasoning: number; cache: { read: number; write: number } }
export const usage = (input: number, output: number, reasoning = 0, read = 0, write = 0): Usage => ({ input, output, reasoning, cache: { read, write } });
const data = (value: unknown): string => JSON.stringify(value);

/** One `opencode.db`, written the way OpenCode 1.19 (`v1…`, `upgrade`, `migrate`) and 2.6.7 (the rest) write it. */
export class OpencodeDatabase {
  readonly db: DatabaseSync;
  constructor(path: string, readonly now: number, kind: "1.x" | "2.x" | "existing") {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON");
    if (kind === "1.x") this.db.exec(V1_TABLES);
    // A database 2.x creates never has the 1.x tables.
    if (kind === "2.x") this.db.exec("CREATE TABLE project (id text PRIMARY KEY, worktree text NOT NULL, time_created integer NOT NULL, time_updated integer NOT NULL, sandboxes text NOT NULL);" + V2_SESSION + V2_MESSAGES);
    if (kind !== "existing") this.db.prepare("INSERT INTO project (id, worktree, time_created, time_updated, sandboxes) VALUES ('global', '/', ?, ?, '[]')").run(now, now);
  }
  close(): void { this.db.close(); }
  run(sql: string, ...values: Array<string | number | null>): void { this.db.prepare(sql).run(...values); }
  transaction(work: () => void): void { this.db.exec("BEGIN"); work(); this.db.exec("COMMIT"); }

  v1Session(id: string, options: { parent?: string; directory?: string; created?: number } = {}): void {
    const created = options.created ?? this.now;
    this.run("INSERT INTO session (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated) VALUES (?, 'global', ?, ?, ?, ?, '1.19.4', ?, ?)",
      id, options.parent ?? null, id, options.directory ?? "/repo/app", id, created, created);
  }
  /** `updated`: the row's own time, which the upgrade copies into the 2.x row as its `completed`; `cwd` null leaves the message without a path. */
  v1Assistant(id: string, session: string, tokens: Usage, options: { completed?: number | null; created?: number; updated?: number; cwd?: string | null; summary?: boolean; parentID?: string; model?: string } = {}): void {
    const completed = options.completed === undefined ? this.now - 1000 : options.completed, created = options.created ?? (completed ?? this.now) - 1000;
    this.run("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)", id, session, created, options.updated ?? completed ?? created,
      data({ role: "assistant", parentID: options.parentID ?? "msg_user", mode: "build", agent: "build", ...(options.cwd === null ? {} : { path: { cwd: options.cwd ?? "/repo/app", root: "/" } }),
        cost: 0, tokens, modelID: options.model ?? "v1-model", providerID: "example", ...(options.summary ? { summary: true } : {}), time: { created, ...(completed === null ? {} : { completed }) } }));
  }
  /** `/compact` in 1.x: a user message with a compaction part, answered by an assistant message marked `summary`, which has the usage. */
  v1Compaction(id: string, session: string, tokens: Usage, completed = this.now - 1000): void {
    this.run("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)", id, session, completed - 1000, completed, data({ role: "user", time: { created: completed - 1000 } }));
    this.run("INSERT INTO part (id, message_id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?)", `prt_${id}`, id, session, completed - 1000, completed, data({ type: "compaction", auto: true }));
    this.v1Assistant(`${id}_summary`, session, tokens, { completed, parentID: id, summary: true });
  }

  /** The tables of migration `20260804233008_loose_psylocke`: `session_v2` beside `session`, `session_message` rebuilt empty. */
  upgrade(): void { this.db.exec("PRAGMA foreign_keys = OFF; BEGIN; DROP TABLE session_message;" + V2_SESSION + V2_MESSAGES + "COMMIT; PRAGMA foreign_keys = ON"); }
  /** What `v1-migration.bun.ts` does for one session, in one transaction: the 1.x rows stay, the 2.x ones are written anew. */
  migrate(session: string): void {
    const rows = this.db.prepare("SELECT id, time_created AS created, time_updated AS updated, data FROM message WHERE session_id = ? ORDER BY time_created, id").all(session) as Array<{ id: string; created: number; updated: number; data: string }>;
    const compactions = new Set(this.db.prepare("SELECT message_id AS id FROM part WHERE session_id = ? AND json_extract(data, '$.type') = 'compaction'").all(session).map(row => String(row.id)));
    this.transaction(() => {
      this.run(`INSERT OR IGNORE INTO session_v2 (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated)
        SELECT id, project_id, parent_id, slug, directory, title, version, time_created, time_updated FROM session WHERE id = ?`, session);
      this.run("DELETE FROM session_message WHERE session_id = ?", session);
      let seq = 0;
      for (const row of rows) {
        const message = JSON.parse(row.data) as { role: string; parentID?: string; summary?: boolean; agent: string; modelID: string; providerID: string; cost: number; tokens: Usage; time: { completed?: number } };
        // The summary message is folded into the compaction row, which gets its text but not its tokens.
        if (message.role === "assistant" && message.summary && compactions.has(message.parentID!)) continue;
        if (compactions.has(row.id)) this.insert(row.id, session, "compaction", seq++, row.created, row.updated, { status: "completed", reason: "auto", summary: "…", time: { created: row.created } });
        else if (message.role === "user") this.insert(row.id, session, "user", seq++, row.created, row.updated, { text: "…", time: { created: row.created } });
        else this.insert(row.id, session, "assistant", seq++, row.created, row.updated, { agent: message.agent, model: { providerID: message.providerID, id: message.modelID, variant: "default" }, content: [],
          cost: message.cost, tokens: message.tokens, time: { created: row.created, ...(message.time.completed === undefined ? {} : { completed: row.updated }) } });
      }
    });
  }

  session(id: string, options: { parent?: string; directory?: string; created?: number; fork?: string } = {}): void {
    const created = options.created ?? this.now - 3_600_000;
    this.run("INSERT INTO session_v2 (id, project_id, parent_id, fork_session_id, slug, directory, version, time_created, time_updated) VALUES (?, 'global', ?, ?, ?, ?, '2.6.7', ?, ?)",
      id, options.parent ?? null, options.fork ?? null, id, options.directory ?? "/repo/app", created, created);
  }
  insert(id: string, session: string, type: string, seq: number, created: number, updated: number, value: unknown): void {
    this.run("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)", id, session, type, seq, created, updated, typeof value === "string" ? value : data(value));
  }
  private seq(session: string): number { return Number(this.db.prepare("SELECT coalesce(max(seq), 0) + 1 AS seq FROM session_message WHERE session_id = ?").get(session)!.seq); }
  /** `session.step.started`, and with `tokens` its `session.step.ended` (or `failed`) as well. */
  assistant(id: string, session: string, tokens?: Usage, options: { created?: number; completed?: number; model?: string } = {}): void {
    const completed = options.completed ?? this.now - 1000, created = options.created ?? completed - 1000;
    this.insert(id, session, "assistant", this.seq(session), created, created, { agent: "build", model: { id: options.model ?? "v2-model", providerID: "example" }, content: [], time: { created } });
    if (tokens) this.finish(id, tokens, completed);
  }
  /** `session.step.ended` for a started step; without `tokens` a step that was interrupted. */
  finish(id: string, tokens: Usage | null, completed = this.now - 1000): void {
    this.run("UPDATE session_message SET data = json_patch(data, ?), time_updated = ? WHERE id = ?", data({ finish: tokens ? "stop" : "error", ...(tokens ? { cost: 0.01, tokens } : {}), time: { completed } }), completed, id);
  }
  compaction(id: string, session: string, created = this.now - 5000): void {
    this.insert(id, session, "compaction", this.seq(session), created, created, { status: "running", reason: "auto", summary: "", time: { created } });
  }
  endCompaction(id: string, status: "completed" | "failed", tokens: Usage | null, updated = this.now - 1000): void {
    this.run("UPDATE session_message SET data = json_patch(data, ?), time_updated = ? WHERE id = ?", data({ status, ...(status === "completed" ? { model: { id: "summary-model", providerID: "example" }, summary: "…" }
      : { error: { type: "compaction.failed", message: "…" } }), ...(tokens ? { cost: 0.02, tokens } : {}) }), updated, id);
  }
  /** Rows of other types: a prompt, a system notice, the idle marker. */
  others(session: string, count: number, prefix = "msg_other"): void {
    let seq = this.seq(session);
    this.transaction(() => { for (let index = 0; index < count; index++) this.insert(`${prefix}_${session}_${index}`, session, "user", seq++, this.now - 1000, this.now - 1000, { text: "…", time: { created: this.now - 1000 } }); });
  }
  /** `session.forked`: the settled history is copied under new ids, with its original times. */
  fork(source: string, id: string, created = this.now): void {
    this.run(`INSERT INTO session_v2 (id, project_id, fork_session_id, slug, directory, version, time_created, time_updated) SELECT ?, project_id, id, ?, directory, version, ?, ? FROM session_v2 WHERE id = ?`, id, id, created, created, source);
    this.run(`INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) SELECT 'msg_' || ? || '_' || seq, ?, type, seq, time_created, time_updated, data FROM session_message
      WHERE session_id = ? AND (type != 'assistant' OR json_extract(data, '$.time.completed') IS NOT NULL) AND (type != 'compaction' OR json_extract(data, '$.status') != 'running') ORDER BY seq`, id, id, source);
  }
}
