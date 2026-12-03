import { lstat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CallSink, Candidate, LedgerCall, LogFile } from "./types";
import { callKey, count, object, text, type ObjectValue } from "./values";

/** Antigravity CLI writes one JSONL transcript per conversation under `brain/<conversation-id>/.system_generated/logs/`. */
export const ANTIGRAVITY_TRANSCRIPT_FILE = "transcript.jsonl";

const stamp = (value: unknown): number | null => {
  const at = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(at) && at >= 0 ? at : null;
};

function firstWorkspacePath(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return "";
  let list: unknown;
  try { list = JSON.parse(raw); } catch { return ""; }
  if (!Array.isArray(list)) return "";
  for (const item of list) {
    if (typeof item !== "string" || !item.trim()) continue;
    const entry = item.trim();
    if (entry.startsWith("file://")) {
      try {
        const path = fileURLToPath(entry);
        if (path) return path.slice(0, 4096);
      } catch { /* ignore malformed URI */ }
    } else if (isAbsolute(entry)) {
      return entry.slice(0, 4096);
    }
  }
  return "";
}

function isWorktreePath(cwd: string, parentId: string): boolean {
  const normalized = cwd.replace(/\\/g, "/");
  return normalized.includes(`/worktrees/${parentId}/`) || normalized.endsWith(`/worktrees/${parentId}`);
}

/**
 * Only workspace path and parent conversation id are read from `conversation_summaries.db` (read-only, no symlink
 * following). Titles, previews and conversation bodies never enter the ledger.
 */
export async function readAntigravityMetadata(file: LogFile): Promise<void> {
  // `<appDataDir>/brain/<conversation-id>/.system_generated/logs/transcript.jsonl` -> `<appDataDir>/conversation_summaries.db`
  const dbPath = join(dirname(dirname(dirname(dirname(dirname(file.path))))), "conversation_summaries.db");
  try {
    const details = await lstat(dbPath);
    if (!details.isFile() || details.isSymbolicLink()) return;
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=1000");
      const query = db.prepare("SELECT workspace_uris, parent_conversation_id FROM conversation_summaries WHERE conversation_id = ?");
      const row = query.get(file.state.sessionId) as { workspace_uris?: unknown; parent_conversation_id?: unknown } | undefined;
      if (!row) return;
      let cwd = firstWorkspacePath(row.workspace_uris);
      const parent = text(row.parent_conversation_id, 256);
      if (parent && parent !== file.state.sessionId) {
        file.state.threadId = file.state.sessionId;
        file.state.parentThread = parent;
        if (!file.state.links.includes(parent) && file.state.links.length < 256) file.state.links.push(parent);
        if (!cwd || isWorktreePath(cwd, parent)) {
          const parentRow = query.get(parent) as { workspace_uris?: unknown } | undefined;
          const parentCwd = firstWorkspacePath(parentRow?.workspace_uris);
          if (parentCwd) cwd = parentCwd;
        }
      } else {
        file.state.threadId = file.state.sessionId;
        file.state.parentThread = null;
      }
      if (cwd) file.state.cwd = cwd;
      file.state.metaSeen = true;
    } finally { db.close(); }
  } catch { /* Metadata DB may be absent, locked, or written after the transcript; retry next poll. */ }
}

/**
 * Antigravity CLI transcript lines: `PLANNER_RESPONSE` and `CHECKPOINT` steps carry per-call token counters
 * (`input_tokens` is fresh non-cached input, separate from `cache_read_tokens`). Each step records a single
 * `created_at` timestamp without response duration, so `start` stays null.
 */
export function parseAntigravityLine(line: string, file: LogFile, sink: CallSink): void {
  if (!/"(?:input_tokens|cache_read_tokens|cache_write_tokens|output_tokens)"/.test(line)) return;
  let row: ObjectValue;
  try { row = object(JSON.parse(line)); } catch { return; }
  const state = file.state;
  const at = stamp(row.created_at);
  if (at === null) return;
  const model = text(row.model, 240) || state.model;
  if (model) state.model = model;
  const input = count(row.input_tokens);
  const cacheRead = count(row.cache_read_tokens);
  const cacheWrite = count(row.cache_write_tokens);
  const output = count(row.output_tokens);
  if (!input && !cacheRead && !cacheWrite && !output) return;
  const reasoning = Math.min(output, count(row.reasoning_tokens));
  const stepIndex = typeof row.step_index === "number" && Number.isInteger(row.step_index) && row.step_index >= 0 ? row.step_index : null;
  const key = stepIndex !== null
    ? callKey(["antigravity", state.sessionId, stepIndex])
    : callKey(["antigravity", state.sessionId, at, model, input, cacheRead, cacheWrite, output]);
  const call: LedgerCall = {
    key,
    source: "antigravity",
    sessionId: state.sessionId,
    cwd: state.cwd,
    model,
    at,
    start: null,
    input,
    cacheWrite,
    cacheRead,
    output,
    reasoning,
    subagent: !!state.parentThread,
  };
  const candidate: Candidate = { call, forked: false };
  const previous = state.open?.call.key === call.key ? state.open : null;
  const settled = previous ? null : state.open;
  state.open = candidate;
  sink(candidate, previous, file, settled);
}
