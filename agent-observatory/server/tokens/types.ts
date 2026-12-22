import type { TokenSource } from "../../shared/tokens";
import type { TokenCall } from "../token-source";

export const HOUR = 3_600_000, DAY = 24 * HOUR;
export const hourOf = (at: number): number => Math.floor(at / HOUR) * HOUR;
export const dayOf = (at: number): number => Math.floor(at / DAY) * DAY;
export const iso = (at: number): string => new Date(at).toISOString();
export const dayText = (at: number): string => iso(at).slice(0, 10);

/** Only this allowlist survives parsing. No provider message bodies are retained. */
export interface LedgerCall extends TokenCall {
  key: string; source: TokenSource; sessionId: string; cwd: string;
}
export interface Candidate {
  call: LedgerCall; forked: boolean; accepted?: boolean;
  /** OpenCode: the session that spawned this call's session, linked once the ledger holds the call (never saved here). */
  parent?: string;
  /** OpenCode: a row of a table this ledger is reading for the first time, so it counts past the dedupe window (never saved). */
  fresh?: boolean;
}
/** Where OpenCode 2's `session_message` table has been read to (./opencode-db `readSessionMessages`); rows are SQLite rowids. */
export interface OpencodeCursor {
  /** The newest row read. */
  row: number;
  /** A row the look-back window behind it, with its message id hashed; null while the table is smaller than the window. */
  anchor: [number, string] | null;
  /** Rows read before their usage was known: a step still going, a compaction still running. */
  open: number[];
  /** Whether the table was once read to its end. */
  done: boolean;
}
export interface ParserState {
  sessionId: string; cwd: string; model: string | null; inputAt: number | null;
  lastTotal: string | null; open: Candidate | null; openInputAt: number | null;
  sessions: string[]; links: string[]; hasForks: boolean;
  metaSeen: boolean; pendingRecord: boolean; legacySessionId: string;
  /**
   * Codex: the rollout's own thread (first `session_meta`) and, for a subagent rollout (`source.subagent`), the thread
   * that spawned it; null when it is not a subagent. Undefined in states saved before 2.13 (see TokenIngester.probeThreads).
   */
  threadId?: string; parentThread?: string | null;
  /** dsh: the local+UTC day stamp this ledger state last parsed (`dshDayStamp`); a calendar change forces the rollover re-read. */
  day?: string;
  /** dsh session log (./dsh-log): its header and the usage fold's open slot; absent until the header is read. */
  dshLog?: DshLogState;
  /** Command Code: when a forked or cloned session's log was written (its header's timestamp); the entries older than it are copies. */
  forkedAt?: number;
  /** ZCode SQLite part cursor and database/WAL identity; no message content. */
  zcode?: { row: number; signature: string; anchor?: string };
  /** OpenCode 2: the read position in `session_message`; `LogFile.offset` stays the 1.x `message` table's. */
  opencode?: OpencodeCursor;
}
/**
 * What a dsh session log's reader keeps between reads. `ok`: the header is a format-4 header (any other leaves the file
 * uncounted). `createdAt`, `seeded` and `cut`: a forked session (`isSeeded`) starts with a copy of its source's history up to a
 * tagged `session/end-seed` marker, all of it older than the fork itself. `slot`: the turn, step and retry the last usage
 * sample belonged to; a later sample of the same attempt replaces it (see ./dsh-log).
 */
export interface DshLogState {
  ok: boolean; createdAt: number; seeded: boolean; cut: boolean; subagent: boolean;
  slot: { turn: number; step: number; retry: number } | null;
}
export interface LogRoot {
  source: TokenSource; path: string;
  /**
   * The one custom Paseo provider whose own config directory this is (gemini-B9, from the daemon's provider config):
   * its sessions that match no Paseo agent still count for that provider. Absent for shared and standard roots.
   */
  provider?: string;
}
export interface LogFile {
  path: string; root: number; source: TokenSource; parentSession: string | null;
  dev: number; ino: number; size: number; mtime: number; offset: number;
  /** Bytes after the last newline are re-read next time, never saved as content. */
  partialBytes: number; state: ParserState;
  imported: boolean;
}
export interface Backfill { done: boolean; files: number; filesDone: number; bytes: number; bytesDone: number }
export type CallSink = (candidate: Candidate, previous: Candidate | null, file: LogFile, settled?: Candidate | null) => void;
export const safeError = (error: unknown): string => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code) ? code : "READ_ERROR";
};
