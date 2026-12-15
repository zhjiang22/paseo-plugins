import { randomUUID } from "node:crypto";
import { appendFile, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ensurePrivateDirectory } from "./paseo-home";
import { telemetryDirectory } from "./telemetry";
import { DROID_TURN_FILE } from "./tokens/parser";
import { DROID_PROVIDER } from "./tokens/roots";
import { safeError } from "./tokens/types";

/** Droid's per-turn usage is kept this long, then dropped by the next rewrite. */
export const TURN_USAGE_RETENTION_MS = 60 * 24 * 3_600_000;
/**
 * One ended Droid turn. Paseo reports the usage of the latest turn only on the live
 * turn-completed event and keeps it on the Agent; the plugin server records it here, because a
 * reader that reloads otherwise loses every earlier turn's counts. `at` is epoch milliseconds.
 */
export interface DroidTurnUsage {
  turnId: string;
  agentId: string;
  provider: string;
  model: string | null;
  cwd: string;
  at: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

export const turnUsageFile = (): string => join(telemetryDirectory(), DROID_TURN_FILE);

const tokenCount = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
const stamp = (value: unknown): number | null => {
  const at = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(at) && at >= 0 ? at : null;
};
const text = (value: unknown, limit: number): string => typeof value === "string" ? value.trim().slice(0, limit) : "";
/** One turn of one Agent: Paseo's turn ids are the provider's (random UUIDs for droid-native), keyed with the Agent to be safe. */
const turnKey = (row: Pick<DroidTurnUsage, "agentId" | "turnId">): string => `${row.agentId}\n${row.turnId}`;

/** What the decision reads of `agent.turn_ended` (Paseo's plugin hook). */
export interface DroidTurnEnded {
  agent: { id: string; provider: string; cwd: string };
  turnId: string | null;
  outcome: { kind: string };
}
/** What the decision reads of the Agent read back after its turn ended (`paseo.agents.ref(id).refresh()`). */
export interface DroidAgentReadback {
  lastUsage?: { inputTokens?: number; cachedInputTokens?: number; outputTokens?: number } | null;
  model?: string | null;
  runtimeInfo?: { model?: string | null } | null;
  cwd?: string | null;
}

/** A turn worth reading the Agent back for: a completed turn, with an id, of a droid-native Agent. */
export function isDroidTurn(ended: DroidTurnEnded): boolean {
  return ended.agent.provider === DROID_PROVIDER && ended.outcome.kind === "completed" && !!ended.turnId?.trim();
}

/**
 * The ledger row for a droid-native turn that just ended, or null when there is nothing to record. Paseo's `agent.turn_ended`
 * carries no usage (none through @getpaseo/plugin 0.21.4), so the figures are the Agent's `lastUsage` read back right after.
 * The droid-native plugin publishes there the usage Droid's `agent_turn_completed` reports, which is the turn's own (Droid
 * reports the session's running total separately), just before it ends the turn. Paseo keeps the last figures when a
 * completion carries none, so the ledger also skips figures equal to the ones it last recorded for the Agent
 * (`repeatsLastTurn`). Two races remain: when the user sends again at once, the read-back can already see the next turn's
 * first usage; and droid-native writes Droid's session-wide `token_usage_update` totals into the same fields, so one that
 * arrives between the completion and the read-back is recorded as the turn's.
 */
export function droidTurnUsage(ended: DroidTurnEnded, readback: DroidAgentReadback | null | undefined, at: number): DroidTurnUsage | null {
  const usage = readback?.lastUsage, turnId = text(ended.turnId, 256), agentId = text(ended.agent.id, 256);
  if (!isDroidTurn(ended) || !usage || !turnId || !agentId) return null;
  const inputTokens = tokenCount(usage.inputTokens), cachedInputTokens = tokenCount(usage.cachedInputTokens), outputTokens = tokenCount(usage.outputTokens);
  if (!inputTokens && !cachedInputTokens && !outputTokens) return null;
  return { turnId, agentId, provider: ended.agent.provider, model: text(readback.model || readback.runtimeInfo?.model, 240) || null,
    cwd: text(readback.cwd || ended.agent.cwd, 4096), at, inputTokens, cachedInputTokens, outputTokens };
}

/**
 * Whether `entry` only repeats the figures last recorded for its Agent (the row with the latest `at`) under another turn: a
 * turn that ended without new usage, whose read-back still shows the previous turn's. The same turn reported again is not a
 * repeat; it replaces its row.
 */
export function repeatsLastTurn(rows: readonly DroidTurnUsage[], entry: DroidTurnUsage): boolean {
  let last: DroidTurnUsage | null = null;
  for (const row of rows) if (row.agentId === entry.agentId && (!last || row.at >= last.at)) last = row;
  return !!last && last.turnId !== entry.turnId && last.inputTokens === entry.inputTokens
    && last.cachedInputTokens === entry.cachedInputTokens && last.outputTokens === entry.outputTokens;
}

/** One line of the ledger, or null for a malformed one (dropped by the next rewrite). */
function lineRecord(line: string): DroidTurnUsage | null {
  let row: unknown;
  try { row = JSON.parse(line); } catch { return null; }
  if (row === null || typeof row !== "object" || Array.isArray(row)) return null;
  const value = row as Record<string, unknown>;
  const turnId = text(value.turnId, 256), agentId = text(value.agentId, 256), at = stamp(value.at);
  if (!turnId || !agentId || at === null) return null;
  return { turnId, agentId, provider: text(value.provider, 1024) || DROID_PROVIDER,
    model: text(value.model, 240) || null, cwd: text(value.cwd, 4096), at,
    inputTokens: tokenCount(value.inputTokens), cachedInputTokens: tokenCount(value.cachedInputTokens),
    outputTokens: tokenCount(value.outputTokens) };
}

/** What `record` did: added a line, rewrote the file, left a repeat out, or failed (warned about). */
export type TurnUsageWrite = "appended" | "rewritten" | "repeat" | "failed";

/**
 * The Droid turn ledger: JSONL at `file`, one turn per line. A turn that is reported again is replaced rather than
 * counted twice, figures that repeat the Agent's last recorded turn are left out (`repeatsLastTurn`), and a rewrite
 * (needed for a repeated turn, an expired line or a malformed one) keeps only the last 60 days. Writes run one at a
 * time, each reading the ledger first, so the last row of an Agent survives restarts; a failure is warned about and
 * never reaches the event handler.
 */
export function createTurnUsageLedger(file = turnUsageFile(), now = Date.now) {
  let queue: Promise<unknown> = Promise.resolve();
  const warn = (error: unknown) => console.warn(`agent-observatory: turn usage write failed (${safeError(error)})`);

  async function read(): Promise<{ rows: DroidTurnUsage[]; content: string; malformed: boolean }> {
    let content: string;
    try { content = await readFile(file, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { rows: [], content: "", malformed: false };
      throw error;
    }
    const rows: DroidTurnUsage[] = [];
    let malformed = false;
    for (const line of content.split("\n")) {
      if (!line.trim()) continue;
      const row = lineRecord(line);
      if (row) rows.push(row); else malformed = true;
    }
    return { rows, content, malformed };
  }

  async function append(entry: DroidTurnUsage, content: string): Promise<void> {
    await ensurePrivateDirectory(dirname(file));
    const prefix = content && !content.endsWith("\n") ? "\n" : "";
    await appendFile(file, `${prefix}${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
  }

  async function rewrite(rows: DroidTurnUsage[], entry: DroidTurnUsage): Promise<void> {
    const cutoff = now() - TURN_USAGE_RETENTION_MS, kept = new Map<string, DroidTurnUsage>();
    for (const row of rows) if (row.at >= cutoff) kept.set(turnKey(row), row);
    kept.set(turnKey(entry), entry);
    const payload = [...kept.values()].map(row => JSON.stringify(row)).join("\n") + "\n";
    await ensurePrivateDirectory(dirname(file));
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      const handle = await open(temporary, "wx", 0o600);
      try { await handle.writeFile(payload, "utf8"); } finally { await handle.close(); }
      await rename(temporary, file);
    } finally { await unlink(temporary).catch(() => {}); }
  }

  async function write(entry: DroidTurnUsage): Promise<TurnUsageWrite> {
    // An unreadable ledger is not written to: without its rows a repeat cannot be told from a new turn.
    const readback = await read();
    if (repeatsLastTurn(readback.rows, entry)) return "repeat";
    const cutoff = now() - TURN_USAGE_RETENTION_MS, key = turnKey(entry);
    const expired = readback.rows.some(row => row.at < cutoff);
    const repeated = readback.rows.some(row => turnKey(row) === key);
    if (!expired && !repeated && !readback.malformed) { await append(entry, readback.content); return "appended"; }
    await rewrite(readback.rows, entry);
    return "rewritten";
  }

  return {
    file,
    /** Appends the turn, or rewrites the ledger when it must replace a turn or drop expired or malformed lines. */
    record(entry: DroidTurnUsage): Promise<TurnUsageWrite> {
      const run = queue.catch(() => {}).then(() => write(entry));
      queue = run.then(() => undefined, () => undefined);
      return run.catch((error): TurnUsageWrite => { warn(error); return "failed"; });
    },
  };
}
