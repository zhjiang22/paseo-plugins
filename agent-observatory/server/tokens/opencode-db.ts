import { DatabaseSync } from "node:sqlite";
import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { setImmediate as yieldLoop } from "node:timers/promises";
import { parseOpendencodeMessage } from "./parser";
import { DAY, type CallSink, type LogFile } from "./types";
import { callKey } from "./values";

/** OpenCode ≥ 1.2 keeps every session, message and part in one database next to the legacy `storage/` tree. */
export const OPENCODE_DB_FILE = "opencode.db";
/** MiMoCode reuses OpenCode's database layout under its own XDG data directory. */
export const MIMO_DB_FILE = "mimocode.db";
/**
 * Rows newer than the watermark minus this many are read again on every poll: a message's row appears when the message
 * starts and gains its tokens and completed time only when it ends, so the window is what catches a message completed
 * after the watermark first passed it. A message that completes later still — this many newer rows ahead of it, several
 * agents writing at once — is not counted; the window is the declared bound, not a promise. (OpenCode 2's table has no
 * such bound: `readSessionMessages` remembers its unfinished rows.)
 */
export const OPENCODE_DB_WINDOW = 512;
/** Rows per batch: `node:sqlite` is synchronous, so one poll never holds the event loop for a whole import. */
const OPENCODE_DB_BATCH = 512;
/** Rows per batch of `session_message`: one can hold a whole step's tool output, which SQLite parses to find its tokens. */
export const SESSION_MESSAGE_BATCH = 64;
/** Unfinished `session_message` rows remembered however far behind the watermark they fall; past this many the oldest go. */
export const MAX_OPEN_ROWS = 512;

export const isOpendencodeDb = (file: LogFile): boolean => file.source === "opencode" && basename(file.path) === OPENCODE_DB_FILE;
export const isMimoDb = (file: LogFile): boolean => file.source === "mimo" && basename(file.path) === MIMO_DB_FILE;
/** SQLite's "database is locked" (SQLITE_BUSY and its extended codes): another process holds the file for now. */
export const isDatabaseBusy = (error: unknown): boolean => ((Number((error as { errcode?: unknown } | null)?.errcode) || 0) & 0xff) === 5;
/** OpenCode stores a Windows directory with forward slashes and shows it with backslashes, as Paseo and 1.x messages do. */
export const nativeDirectory = (path: string, platform: NodeJS.Platform = process.platform): string =>
  platform === "win32" && /^(?:[A-Za-z]:\/|\/\/)/.test(path) ? path.replaceAll("/", "\\") : path;

/**
 * Which tables an OpenCode database has: 1.x keeps `session` and `message`; a database 2.x created has only `session_v2`
 * and `session_message`; one it upgraded has all four, filled session by session. A 1.x database can hold an unused
 * `session_message` without `session_v2`, and an early 2.x preview's has `message` beside a `session` renamed `session_v2`.
 */
function opencodeTables(db: DatabaseSync): { message: boolean; session: "session" | "session_v2"; sessionMessage: boolean } {
  const names = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('message', 'session', 'session_message', 'session_v2')").all().map(row => String(row.name)));
  return { message: names.has("message"), session: !names.has("session") && names.has("session_v2") ? "session_v2" : "session",
    sessionMessage: names.has("session_message") && names.has("session_v2") };
}

/**
 * Reads the assistant messages a database holds past the watermark, earliest first, and moves the watermark along.
 * Returns whether the watermark moved (a poll over an unchanged database must not dirty the ledger). A database
 * replaced whole (a reinstall) has a smaller top rowid than the watermark: it is read from its first row again, and
 * the message ids deduplicate what both versions counted. Opens read-only: the database is OpenCode's, never written;
 * a failed open or a vanished file throws (the root shows it). Orphan rows whose session is gone count as top-level.
 * OpenCode 2's tables are read after the 1.x ones, with a watermark of their own (`readSessionMessages`).
 */
export async function readOpendencodeDb(file: LogFile, sink: CallSink, onBytes?: (bytes: number) => void, sessionIds?: readonly string[]): Promise<boolean> {
  if (sessionIds && !sessionIds.length) return false;
  // The database's own times keep it in the hot poll; a vanished file throws and the root shows it.
  const details = await stat(file.path);
  file.size = details.size; file.mtime = details.mtimeMs;
  const start = file.offset;
  const db = new DatabaseSync(file.path, { readOnly: true });
  try {
    // MiMoCode has only the 1.x tables, and its rows are read as they always were.
    const tables = isOpendencodeDb(file) ? opencodeTables(db) : null;
    // A database with neither generation's tables is no OpenCode database (yet): the query below says so.
    if (tables?.sessionMessage && !tables.message) return await readSessionMessages(db, file, sink, onBytes, sessionIds, false);
    // On-demand recaps read only their sessions, never every message in this shared database.
    const filter = sessionIds ? ` AND m.session_id IN (${sessionIds.map(() => "?").join(",")})` : "";
    const top = (db.prepare("SELECT max(m.rowid) AS top FROM message m WHERE 1=1" + filter).get(...(sessionIds ?? [])) as { top: number | null }).top ?? 0;
    if (top < file.offset) file.offset = 0;
    const read = db.prepare(
      `SELECT m.rowid AS rowid, m.id AS id, m.session_id AS sessionId, m.data AS data, s.parent_id AS parent${tables ? ", s.directory AS directory" : ""} FROM message m LEFT JOIN ${tables?.session ?? "session"} s ON s.id = m.session_id WHERE m.rowid > ?` + filter + " ORDER BY m.rowid LIMIT " + OPENCODE_DB_BATCH,
    );
    let cursor = Math.max(0, file.offset - OPENCODE_DB_WINDOW);
    for (;;) {
      const batch = read.all(cursor, ...(sessionIds ?? [])) as Array<Record<string, unknown>>;
      for (const row of batch) {
        cursor = Math.max(cursor, Number(row.rowid));
        let message: unknown;
        try { message = JSON.parse(String(row.data)); } catch { continue; }
        if (!message || typeof message !== "object" || Array.isArray(message)) continue;
        const fields = message as Record<string, unknown>;
        if (typeof fields.role === "string" && fields.role !== "assistant") continue;
        // The row's session id is the column; legacy data carried it in the JSON, migrated rows do not. Same for the id.
        if (typeof fields.id !== "string") fields.id = String(row.id ?? "");
        if (typeof fields.sessionID !== "string") fields.sessionID = String(row.sessionId ?? "");
        parseOpendencodeMessage(fields, file, sink, row.parent != null, tables ? beside(row) : undefined);
        onBytes?.(String(row.data).length);
      }
      file.offset = cursor; // each batch is durable on its own; a crash resumes from the watermark
      if (batch.length < OPENCODE_DB_BATCH) break;
      await yieldLoop();
    }
    const moved = file.offset !== start;
    return tables?.sessionMessage ? await readSessionMessages(db, file, sink, onBytes, sessionIds, true) || moved : moved;
  } finally { db.close(); }
}
const beside = (row: Record<string, unknown>) => ({ directory: nativeDirectory(String(row.directory ?? "")), parent: row.parent == null ? null : String(row.parent) });

/**
 * OpenCode 2 (since 2.0): one row per transcript entry in `session_message`, its session in `session_v2`. Checked against
 * https://github.com/anomalyco/opencode/tree/v2.6.7/packages/core/src/session (`sql.ts`, `projector.ts`, `stats.ts`).
 * Two types carry usage. An `assistant` row is one model response: it appears when the step starts and gains `tokens` and
 * `time.completed` when it ends. A `compaction` row carries the usage of writing the summary once it is `completed` or
 * `failed` (paid for all the same, though a failed one names no model); its end is the row's `time_updated`.
 *
 * Not counted here, because they are counted elsewhere:
 * - a message 2.x copied from the 1.x `message` table under its own id. The 1.x row is the one that counts: the copy's
 *   `completed` is when the old row last changed, which can be months later. An unfinished 1.x row does not stand in the way.
 * - what a fork copied from the session it came from, under new ids: older than the fork itself, as OpenCode's own statistics
 *   tell them apart.
 *
 * The watermark (`ParserState.opencode`) has the guarantee of the 1.x one and two more. Unfinished rows are remembered by
 * rowid and looked at again on every read, however many rows were written since. And SQLite hands rowids out again once the
 * newest rows are deleted (a committed revert, a deleted session): `anchor`, a row one window behind the watermark, still being
 * in place proves that no row before it is new; otherwise the table is read from its start again, and the message ids deduplicate.
 */
async function readSessionMessages(db: DatabaseSync, file: LogFile, sink: CallSink, onBytes: ((bytes: number) => void) | undefined, sessionIds: readonly string[] | undefined, migrated: boolean): Promise<boolean> {
  const saved = sessionIds ? undefined : file.state.opencode, before = JSON.stringify(saved);
  const anchorAt = db.prepare("SELECT rowid AS row, id FROM session_message WHERE rowid <= ? ORDER BY rowid DESC LIMIT 1");
  const inPlace = !saved?.anchor || (([row, id]) => { const found = anchorAt.get(row); return found?.row === row && callKey([found.id]) === id; })(saved.anchor);
  const kept = inPlace ? saved : undefined, start = kept?.anchor?.[0] ?? 0;
  // The first time through, no row past the position can have been counted, whatever its age, unless the ledger read 1.x
  // rows whose table is gone now: which of the copies it counted can no longer be told.
  const first = (saved === undefined || (!saved.done && inPlace)) && (migrated || file.offset === 0), known = kept?.row ?? 0;
  const from = (rows: string) => db.prepare(
    "SELECT m.rowid AS row, m.id AS id, m.session_id AS sessionId, m.type AS type, m.time_updated AS updated, s.parent_id AS parent, s.directory AS directory, " +
    "CASE WHEN m.type IN ('assistant', 'compaction') AND json_valid(m.data) AND (s.fork_session_id IS NULL OR m.time_created >= s.time_created)" +
    (migrated ? " AND NOT EXISTS (SELECT 1 FROM message o WHERE o.id = m.id AND CASE WHEN json_valid(o.data) THEN json_extract(o.data, '$.time.completed') IS NOT NULL ELSE 0 END)" : "") +
    " THEN json_extract(m.data, '$.model.id', '$.status', '$.tokens', '$.time') END AS usage " +
    `FROM (${rows}) p JOIN session_message m ON m.rowid = p.row LEFT JOIN session_v2 s ON s.id = m.session_id ORDER BY p.row`,
  );
  let open = new Set(kept?.open);
  const take = (row: Record<string, unknown>): void => {
    const rowid = Number(row.row);
    open.delete(rowid);
    if (typeof row.usage !== "string") return;
    const [model, status, tokens, times] = JSON.parse(row.usage) as [unknown, unknown, unknown, { created?: unknown; completed?: unknown } | null];
    const created = times?.created, compaction = row.type === "compaction";
    if (compaction ? status === "running" : typeof times?.completed !== "number") { open.add(rowid); return; }
    // An imported session's rows are all "updated" by the import: no compaction takes a day, so that one goes by its start.
    const updated = Number(row.updated), completed = !compaction ? times?.completed : typeof created === "number" && updated - created > DAY ? created : updated;
    parseOpendencodeMessage({ id: row.id, sessionID: row.sessionId, modelID: model, tokens, time: { created, completed } }, file, sink, row.parent != null,
      { ...beside(row), fresh: first && rowid > known });
    onBytes?.(row.usage.length);
  };
  // Unfinished rows the scan below no longer reaches; one that is gone is forgotten.
  const behind = [...open].filter(row => row <= start), again = behind.length ? from("SELECT value AS row FROM json_each(?)") : null;
  for (let index = 0; index < behind.length; index += SESSION_MESSAGE_BATCH) {
    const rows = behind.slice(index, index + SESSION_MESSAGE_BATCH);
    for (const row of rows) open.delete(row);
    for (const row of again!.all(JSON.stringify(rows))) take(row);
    await yieldLoop();
  }
  const read = from("SELECT rowid AS row FROM session_message WHERE rowid > ?" + (sessionIds ? ` AND session_id IN (${sessionIds.map(() => "?").join(",")})` : "") + " ORDER BY rowid LIMIT " + SESSION_MESSAGE_BATCH);
  for (let cursor = start; ;) {
    const batch = read.all(cursor, ...(sessionIds ?? []));
    for (const row of batch) { cursor = Number(row.row); take(row); }
    const ended = batch.length < SESSION_MESSAGE_BATCH;
    if (!sessionIds) {
      // Each batch is durable on its own, like the 1.x watermark. An empty table has not been read yet: an upgrade fills it later.
      const anchor = anchorAt.get(cursor - OPENCODE_DB_WINDOW);
      open = new Set([...open].sort((a, b) => a - b).slice(-MAX_OPEN_ROWS));
      file.state.opencode = { row: cursor, anchor: anchor ? [Number(anchor.row), callKey([anchor.id])] : null, open: [...open], done: !!saved?.done || (ended && cursor > 0) };
    }
    if (ended) break;
    await yieldLoop();
  }
  return !sessionIds && JSON.stringify(file.state.opencode) !== before;
}
