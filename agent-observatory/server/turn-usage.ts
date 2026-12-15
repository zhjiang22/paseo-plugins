import { randomUUID } from "node:crypto";
import { appendFile, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ensurePrivateDirectory } from "./paseo-home";
import { telemetryDirectory } from "./telemetry";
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

export const turnUsageFile = (): string => join(telemetryDirectory(), "turn-usage.jsonl");

const tokenCount = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
const stamp = (value: unknown): number | null => {
  const at = typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(at) && at >= 0 ? at : null;
};
const text = (value: unknown, limit: number): string => typeof value === "string" ? value.trim().slice(0, limit) : "";

/** One line of the ledger, or null for a malformed one (dropped by the next rewrite). */
function lineRecord(line: string): DroidTurnUsage | null {
  let row: unknown;
  try { row = JSON.parse(line); } catch { return null; }
  if (row === null || typeof row !== "object" || Array.isArray(row)) return null;
  const value = row as Record<string, unknown>;
  const turnId = text(value.turnId, 256), agentId = text(value.agentId, 256), at = stamp(value.at);
  if (!turnId || !agentId || at === null) return null;
  return { turnId, agentId, provider: text(value.provider, 1024) || "droid-native",
    model: text(value.model, 240) || null, cwd: text(value.cwd, 4096), at,
    inputTokens: tokenCount(value.inputTokens), cachedInputTokens: tokenCount(value.cachedInputTokens),
    outputTokens: tokenCount(value.outputTokens) };
}

/**
 * The Droid turn ledger: JSONL at `file`, one turn per line. A turn that is reported again is replaced rather than
 * counted twice, and a rewrite (needed for a repeated turn, an expired line or a malformed one) keeps only the last
 * 60 days. Writes run one at a time; a failure is warned about and never reaches the event handler.
 */
export function createTurnUsageLedger(file = turnUsageFile(), now = Date.now) {
  let queue: Promise<unknown> = Promise.resolve();
  const warn = (error: unknown) => console.warn(`agent-observatory: turn usage write failed (${safeError(error)})`);

  async function read(): Promise<{ rows: DroidTurnUsage[]; content: string; malformed: boolean } | null> {
    let content: string;
    try { content = await readFile(file, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { rows: [], content: "", malformed: false };
      warn(error);
      return null;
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
    for (const row of rows) if (row.at >= cutoff) kept.set(row.turnId, row);
    kept.set(entry.turnId, entry);
    const payload = [...kept.values()].map(row => JSON.stringify(row)).join("\n") + "\n";
    await ensurePrivateDirectory(dirname(file));
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      const handle = await open(temporary, "wx", 0o600);
      try { await handle.writeFile(payload, "utf8"); } finally { await handle.close(); }
      await rename(temporary, file);
    } finally { await unlink(temporary).catch(() => {}); }
  }

  async function write(entry: DroidTurnUsage): Promise<void> {
    const readback = await read();
    if (!readback) { await append(entry, ""); return; }
    const cutoff = now() - TURN_USAGE_RETENTION_MS;
    const expired = readback.rows.some(row => row.at < cutoff);
    const repeated = readback.rows.some(row => row.turnId === entry.turnId);
    if (!expired && !repeated && !readback.malformed) await append(entry, readback.content);
    else await rewrite(readback.rows, entry);
  }

  return {
    file,
    /** Appends the turn, or rewrites the ledger when it must replace a turn or drop expired or malformed lines. */
    record(entry: DroidTurnUsage): Promise<void> {
      const run = queue.catch(() => {}).then(() => write(entry));
      queue = run.then(() => undefined, () => undefined);
      return run.catch(warn);
    },
  };
}
