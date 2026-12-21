import { DatabaseSync } from "node:sqlite";
import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { setImmediate as yieldLoop } from "node:timers/promises";
import { parseOpendencodeMessage } from "./parser";
import type { CallSink, LogFile } from "./types";

/** OpenCode ≥ 1.2 keeps every session, message and part in one database next to the legacy `storage/` tree. Since 2.6
 * new sessions live in `session_v2` and their messages in `session_message`; the older `message` rows stay beside them. */
export const OPENCODE_DB_FILE = "opencode.db";
/** MiMoCode reuses OpenCode's database layout under its own XDG data directory. */
export const MIMO_DB_FILE = "mimocode.db";
/**
 * Rows newer than the watermark minus this many are read again on every poll: a message's row appears when the message
 * starts and gains its tokens and completed time only when it ends, so the window is what catches a message completed
 * after the watermark first passed it. A message that completes later still — this many newer rows ahead of it, several
 * agents writing at once — is not counted; the window is the declared bound, not a promise.
 */
export const OPENCODE_DB_WINDOW = 512;
/** Rows per batch: `node:sqlite` is synchronous, so one poll never holds the event loop for a whole import. */
const OPENCODE_DB_BATCH = 512;

export const isOpendencodeDb = (file: LogFile): boolean => file.source === "opencode" && basename(file.path) === OPENCODE_DB_FILE;
export const isMimoDb = (file: LogFile): boolean => file.source === "mimo" && basename(file.path) === MIMO_DB_FILE;

type TableRow = Record<string, unknown>;

const objectField = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** OpenCode on Windows writes `C:/Users/...`; the ledger and project matching use the platform's backslash paths. */
const normalizeDirectory = (path: string): string => /^[A-Za-z]:[\\/]/.test(path) ? path.replace(/\//g, "\\") : path;

/**
 * OpenCode 2.6's `session_message` JSON carries the model as `{ id, providerID }` and has no top-level path; the session's
 * `directory` is the working directory. Normalize it to the message shape the legacy parser reads.
 */
function normalizeV2Message(fields: Record<string, unknown>, directory: unknown): void {
  const model = objectField(fields.model);
  if (!fields.modelID && typeof model?.id === "string") fields.modelID = model.id;
  const cwd = typeof directory === "string" && directory ? normalizeDirectory(directory) : "";
  if (!cwd) return;
  const path = objectField(fields.path);
  if (path) { if (typeof path.cwd !== "string" || !path.cwd) path.cwd = cwd; }
  else fields.path = { cwd };
}

/**
 * A completed compaction row carries its usage on `tokens` and `model`, with only `time.created` (the row's
 * `time_updated` is its completion). Fill in the completed stamp the parser needs; non-completed compactions stay out.
 */
function normalizeV2Compaction(fields: Record<string, unknown>, createdAt: unknown, updatedAt: unknown): boolean {
  if (fields.status !== "completed") return false;
  const time = objectField(fields.time) ?? (fields.time = {});
  if (time.completed === undefined) {
    const created = typeof time.created === "number" ? time.created : typeof createdAt === "number" ? createdAt : null;
    const updated = typeof updatedAt === "number" ? updatedAt : null;
    const completed = created !== null && updated !== null && updated >= created ? updated : created;
    if (created !== null) { if (time.created === undefined) time.created = created; }
    if (completed !== null) time.completed = completed;
  }
  return true;
}

/**
 * Reads the assistant messages a database holds past their watermarks, earliest first, and moves each watermark along:
 * `file.offset` for the legacy `message`/`session` tables and `file.state.opencode.row` for OpenCode 2.6's
 * `session_message`/`session_v2` tables (which coexist with the older rows). Returns whether either watermark moved (a
 * poll over an unchanged database must not dirty the ledger). A database replaced whole (a reinstall) has a smaller top
 * rowid than a watermark: it is read from its first row again, and the message ids deduplicate what both versions
 * counted. Opens read-only: the database is OpenCode's, never written; a failed open or a vanished file throws (the
 * root shows it). Orphan rows whose session is gone count as top-level. `onThread` receives each read row's child and
 * parent session ids so reads attribute a subagent session to the session that spawned it.
 */
export async function readOpendencodeDb(file: LogFile, sink: CallSink, onBytes?: (bytes: number) => void, sessionIds?: readonly string[], onThread?: (child: string, parent: string) => void): Promise<boolean> {
  if (sessionIds && !sessionIds.length) return false;
  // The database's own times keep it in the hot poll; a vanished file throws and the root shows it.
  const details = await stat(file.path);
  file.size = details.size; file.mtime = details.mtimeMs;
  const start = file.offset, startV2 = file.state.opencode?.row ?? 0;
  const db = new DatabaseSync(file.path, { readOnly: true });
  try {
    // On-demand recaps read only their sessions, never every message in this shared database.
    const filter = sessionIds ? ` AND m.session_id IN (${sessionIds.map(() => "?").join(",")})` : "";
    const filterArgs = sessionIds ?? [];
    const hasTable = (name: string): boolean => !!db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
    const readRows = async (read: ReturnType<DatabaseSync["prepare"]>, cursor: number, v2: boolean, progress?: (cursor: number) => void): Promise<number> => {
      for (;;) {
        const batch = read.all(cursor, ...filterArgs) as TableRow[];
        for (const row of batch) {
          cursor = Math.max(cursor, Number(row.rowid));
          const child = String(row.sessionId ?? "").trim(), parent = typeof row.parent === "string" ? row.parent.trim() : "";
          if (parent && child && parent !== child) onThread?.(child.slice(0, 256), parent.slice(0, 256));
          let message: unknown;
          try { message = JSON.parse(String(row.data)); } catch { continue; }
          if (!message || typeof message !== "object" || Array.isArray(message)) continue;
          const fields = message as Record<string, unknown>;
          if (!v2 && typeof fields.role === "string" && fields.role !== "assistant") continue;
          // The row's session id is the column; legacy data carried it in the JSON, migrated rows do not. Same for the id.
          if (typeof fields.id !== "string") fields.id = String(row.id ?? "");
          if (typeof fields.sessionID !== "string") fields.sessionID = String(row.sessionId ?? "");
          if (v2) {
            if (row.type === "compaction" && !normalizeV2Compaction(fields, row.createdAt, row.timeUpdated)) continue;
            normalizeV2Message(fields, row.directory);
            // Each v2 row belongs to a session_v2 row; without one it has no working directory (never the previous row's).
            if (typeof row.directory !== "string" || !row.directory) file.state.cwd = "";
          }
          parseOpendencodeMessage(fields, file, sink, row.parent != null);
          onBytes?.(String(row.data).length);
        }
        progress?.(cursor); // each batch is durable on its own; a crash resumes from the watermark
        if (batch.length < OPENCODE_DB_BATCH) break;
        await yieldLoop();
      }
      return cursor;
    };

    const hasLegacy = hasTable("message");
    const hasV2 = hasTable("session_message");
    if (!hasLegacy && !hasV2) throw new Error("OpenCode database has no message table");
    // Legacy OpenCode tables: an older database holds only these, a newer one keeps them beside session_message.
    if (hasLegacy) {
      const hasLegacySessions = hasTable("session");
      const top = (db.prepare("SELECT max(m.rowid) AS top FROM message m WHERE 1=1" + filter).get(...filterArgs) as { top: number | null }).top ?? 0;
      if (top < file.offset) file.offset = 0;
      const readLegacy = db.prepare(
        "SELECT m.rowid AS rowid, m.id AS id, m.session_id AS sessionId, m.data AS data, " +
        (hasLegacySessions ? "s.parent_id AS parent " : "NULL AS parent ") +
        "FROM message m " + (hasLegacySessions ? "LEFT JOIN session s ON s.id = m.session_id " : "") + "WHERE m.rowid > ?" + filter + " ORDER BY m.rowid LIMIT " + OPENCODE_DB_BATCH,
      );
      file.offset = await readRows(readLegacy, Math.max(0, file.offset - OPENCODE_DB_WINDOW), false, cursor => { file.offset = cursor; });
    }

    // OpenCode 2.6: session_message holds every message of session_v2; its type column is the role. Assistant and
    // completed compaction rows carry model calls.
    if (hasV2) {
      const hasSessions = hasTable("session_v2");
      const topV2 = (db.prepare("SELECT max(m.rowid) AS top FROM session_message m WHERE m.type IN ('assistant', 'compaction')" + filter).get(...filterArgs) as { top: number | null }).top ?? 0;
      const saved = file.state.opencode?.row ?? 0;
      if (topV2 < saved) file.state.opencode = { row: 0 };
      const readV2 = db.prepare(
        "SELECT m.rowid AS rowid, m.id AS id, m.session_id AS sessionId, m.type AS type, m.time_created AS createdAt, m.time_updated AS timeUpdated, m.data AS data, " +
        (hasSessions ? "s.parent_id AS parent, s.directory AS directory " : "NULL AS parent, NULL AS directory ") +
        "FROM session_message m " + (hasSessions ? "LEFT JOIN session_v2 s ON s.id = m.session_id " : "") +
        "WHERE m.rowid > ? AND m.type IN ('assistant', 'compaction')" + filter + " ORDER BY m.rowid LIMIT " + OPENCODE_DB_BATCH,
      );
      const cursor = await readRows(readV2, Math.max(0, (file.state.opencode?.row ?? 0) - OPENCODE_DB_WINDOW), true, at => { file.state.opencode = { row: at }; });
      file.state.opencode = { row: cursor }; // the next poll re-reads the window below it
    }
    return file.offset !== start || (file.state.opencode?.row ?? 0) !== startV2;
  } finally { db.close(); }
}

/**
 * Reads every subagent link (`session_v2.parent_id` and the legacy `session.parent_id`) from an OpenCode/MiMo
 * database. Called once at startup so sessions counted before their parent relation was read are attributed too.
 * Opens read-only; a missing table on an older database is simply skipped.
 */
export function readOpendencodeThreads(path: string, onThread: (child: string, parent: string) => void): void {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const hasTable = (name: string): boolean => !!db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
    for (const table of ["session_v2", "session"]) {
      if (!hasTable(table)) continue;
      for (const row of db.prepare(`SELECT id, parent_id AS parent FROM ${table} WHERE parent_id IS NOT NULL`).all() as TableRow[]) {
        const child = typeof row.id === "string" ? row.id.trim().slice(0, 256) : "";
        const parent = typeof row.parent === "string" ? row.parent.trim().slice(0, 256) : "";
        if (child && parent && child !== parent) onThread(child, parent);
      }
    }
  } finally { db.close(); }
}
