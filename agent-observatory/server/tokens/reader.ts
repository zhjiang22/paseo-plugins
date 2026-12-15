import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { setImmediate as yieldLoop } from "node:timers/promises";
import { initialParser, dshDayStamp, parseClineDoc, parseDshLedger, parseDroidTurns, parseGrokUsage, parseLine, parseOpendencodeDoc } from "./parser";
import { isOpendencodeDb } from "./opencode-db";
import { readAntigravityMetadata } from "./antigravity-parser";
import { readKimiMetadata } from "./kimi-parser";
import { tailZcode } from "./zcode-reader";
import { dshZstd, isDshLedger, parseDshLogLine, zstdFrameEnd } from "./dsh-log";
import type { CallSink, LogFile, ParserState } from "./types";

const CHUNK = 256 * 1024, MAX_LINE = 16 * 1024 * 1024;
/** A log path that has become a symlink is not followed (`ELOOP`); the next scan stops tracking it. */
const OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);

/** A log's first line (for its `session_meta`), at most `limit` bytes, or null (missing, a symlink, no newline within the limit). */
export async function readFirstLine(path: string, limit = 1024 * 1024): Promise<string | null> {
  let handle;
  try { handle = await open(path, OPEN_FLAGS); } catch { return null; }
  try {
    const parts: Buffer[] = [], buffer = Buffer.allocUnsafe(64 * 1024);
    for (let position = 0; position < limit;) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, limit - position), position);
      if (!bytesRead) return null;
      const end = buffer.subarray(0, bytesRead).indexOf(10);
      parts.push(Buffer.from(buffer.subarray(0, end < 0 ? bytesRead : end)));
      if (end >= 0) return Buffer.concat(parts).toString("utf8");
      position += bytesRead;
    }
    return null;
  } catch { return null; }
  finally { await handle.close(); }
}

/**
 * The working directory of a Grok session: its group directory is the URL-encoded cwd; a cwd too long for a file name
 * becomes a slug plus a hash, with the original path in the group's `.cwd` file (Grok's session docs). "" when unknown.
 */
export async function grokCwd(path: string): Promise<string> {
  const group = dirname(dirname(path));
  try { const decoded = decodeURIComponent(basename(group)); if (isAbsolute(decoded)) return decoded.slice(0, 4096); } catch { /* not URL-encoded */ }
  let handle;
  try { handle = await open(join(group, ".cwd"), OPEN_FLAGS); } catch { return ""; }
  try {
    const buffer = Buffer.alloc(4096), { bytesRead } = await handle.read(buffer, 0, buffer.length, 0), text = buffer.subarray(0, bytesRead).toString("utf8").trim();
    return isAbsolute(text) && !text.includes("\n") ? text : "";
  } catch { return ""; }
  finally { await handle.close(); }
}

/**
 * No readFile, locks or writes on provider roots. Incomplete lines stay on disk, not in the checkpoint. `onReset`: the log is read
 * again from the start (replaced, cut short, rewritten), told with the state read of it so far before `file` takes in the new one.
 */
export async function tailFile(file: LogFile, sink: CallSink, onBytes?: (bytes: number) => void, onReset?: (lost: ParserState) => void): Promise<boolean> {
  if (file.source === "zcode") return tailZcode(file, sink, onBytes, onReset);
  let handle;
  try { handle = await open(file.path, OPEN_FLAGS); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ELOOP") return false; throw error; }
  try {
    return await (file.source === "grok" ? readWhole(file, handle, sink, parseGrokUsage, true, MAX_WHOLE_FILE, onBytes)
      : file.source === "opencode" && !isOpendencodeDb(file) ? readWhole(file, handle, sink, parseOpendencodeDoc, false, MAX_WHOLE_FILE, onBytes)
      : file.source === "cline" || file.source === "roo" || file.source === "kilo" ? readWhole(file, handle, sink, parseClineDoc, false, MAX_TASK_FILE, onBytes)
      // Factory Droid: the plugin's own turn-usage ledger, written as each droid-native turn ends.
      : file.source === "droid" ? readWhole(file, handle, sink, parseDroidTurns, false, MAX_TASK_FILE, onBytes)
      // The ledger's newest day closes at midnight even when dsh never writes again; re-read across any calendar change, and once
      // when it was last parsed by a version that did not record which sessions it counts.
      : isDshLedger(file) ? readWhole(file, handle, sink, parseDshLedger, false, MAX_TASK_FILE, onBytes, file.state.day !== dshDayStamp() || !file.state.metaSeen)
      // A dsh session log: Zstandard frames, or plain lines (parseLine) when written uncompressed.
      : file.source === "dsh" && file.path.endsWith(".zstd") ? tailZstdLog(file, handle, sink, onBytes, onReset)
      : tailOpen(file, handle, sink, onBytes, onReset));
  } finally { await handle.close(); }
}

/**
 * A document rewritten in place or replaced (Grok's `usage.json`, an OpenCode legacy message file, a Cline task
 * transcript) is read whole whenever its identity, size or modification time changes; `offset` is the size of the
 * version read. Text that does not parse yet (a write in progress) leaves the offset behind, so the next poll reads
 * it again. `maxBytes` is per source: Grok's usage summaries stay tiny, a Cline task transcript grows with the whole
 * task (the parser slices to its last 20,000 rows).
 */
const MAX_WHOLE_FILE = 4 * 1024 * 1024, MAX_TASK_FILE = 64 * 1024 * 1024;
async function readWhole(file: LogFile, handle: FileHandle, sink: CallSink, parse: (content: string, file: LogFile, sink: CallSink) => boolean,
  workingDirectory: boolean, maxBytes: number, onBytes?: (bytes: number) => void, force = false): Promise<boolean> {
  const details = await handle.stat();
  if (!details.isFile()) return false;
  const changed = details.dev !== file.dev || details.ino !== file.ino || details.size !== file.size || details.mtimeMs !== file.mtime;
  if (!force && !changed && file.offset === details.size) return false;
  file.dev = details.dev; file.ino = details.ino; file.size = details.size; file.mtime = details.mtimeMs; file.partialBytes = 0;
  if (details.size > maxBytes) { file.offset = details.size; return changed; }
  const buffer = Buffer.alloc(details.size);
  let read = 0;
  while (read < buffer.length) { const { bytesRead } = await handle.read(buffer, read, buffer.length - read, read); if (!bytesRead) break; read += bytesRead; }
  onBytes?.(read);
  if (workingDirectory && !file.state.cwd) file.state.cwd = await grokCwd(file.path);
  const parsed = read === details.size && parse(buffer.subarray(0, read).toString("utf8"), file, sink);
  if (parsed) file.offset = details.size;
  return changed || parsed;
}

async function tailOpen(file: LogFile, handle: FileHandle, sink: CallSink, onBytes?: (bytes: number) => void, onReset?: (lost: ParserState) => void): Promise<boolean> {
  const details = await handle.stat();
  if (!details.isFile()) return false;
  const initialOffset = file.offset;
  const changed = details.dev !== file.dev || details.ino !== file.ino || details.size !== file.size || details.mtimeMs !== file.mtime;
  if (details.dev !== file.dev || details.ino !== file.ino || details.size < file.offset || details.size < file.size ||
      (details.size === file.size && details.mtimeMs !== file.mtime && file.offset === details.size)) {
    onReset?.(file.state);
    file.offset = 0; file.partialBytes = 0; file.state = initialParser(file.path, file.parentSession, file.source);
  }
  // The unchanged partial suffix remains on disk. Retrying it cannot complete a line and must not dirty the ledger.
  if (!changed && file.partialBytes > 0 && file.offset + file.partialBytes === details.size) return false;
  file.dev = details.dev; file.ino = details.ino; file.size = details.size; file.mtime = details.mtimeMs;
  if (file.source === "kimi" && !file.state.metaSeen) await readKimiMetadata(file);
  if (file.source === "antigravity" && !file.state.metaSeen) await readAntigravityMetadata(file);
  if (file.offset >= details.size) return changed;
  let position = file.offset, committed = file.offset, carry = Buffer.alloc(0), skipping = false, yieldedAt = performance.now();
  const buffer = Buffer.allocUnsafe(CHUNK);
  while (position < details.size) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(CHUNK, details.size - position), position);
    if (!bytesRead) break;
    const chunkStart = position; position += bytesRead; onBytes?.(bytesRead);
    let begin = 0;
    for (let end = buffer.indexOf(10, begin); end !== -1 && end < bytesRead; end = buffer.indexOf(10, begin)) {
      if (!skipping) {
        const line = carry.length ? Buffer.concat([carry, buffer.subarray(begin, end)]) : buffer.subarray(begin, end);
        if (line.length <= MAX_LINE) parseLine(line.toString("utf8"), file, sink);
      }
      carry = Buffer.alloc(0); skipping = false; begin = end + 1;
      committed = chunkStart + begin; file.offset = committed;
      if (performance.now() - yieldedAt >= 20) { await yieldLoop(); yieldedAt = performance.now(); }
    }
    if (!skipping && begin < bytesRead) {
      carry = Buffer.concat([carry, buffer.subarray(begin, bytesRead)]);
      if (carry.length > MAX_LINE) { carry = Buffer.alloc(0); skipping = true; }
    }
    if (performance.now() - yieldedAt >= 20) { await yieldLoop(); yieldedAt = performance.now(); }
  }
  file.partialBytes = position - committed;
  return changed || file.offset !== initialOffset;
}

/**
 * A log of concatenated Zstandard frames, each one complete append (dsh's `session.v4.jsonl.zstd`): read from the end of the
 * last frame read, each complete frame decoded on its own and its lines parsed. A frame the file ends inside (a torn tail, or
 * an append still being written) stays on disk until it is complete; dsh replaces a torn tail before it appends again, and
 * the frames after it are read from the same position. A file replaced or cut below that position is read again from the
 * start (the call keys deduplicate). A complete frame that does not decode (or decodes past 256 MB) is skipped, as a line
 * too long is in other logs. At bytes that are not a frame the read stops there and reports it on the root, then waits for
 * the file to change; without Node's Zstandard support (Node 22.15+) every read reports `ZSTD_UNAVAILABLE` and counts nothing.
 */
const MAX_FRAME = 256 * 1024 * 1024, MAX_PLAIN = 256 * 1024 * 1024;
function failure(code: string): NodeJS.ErrnoException { const error = new Error(code) as NodeJS.ErrnoException; error.code = code; return error; }
async function tailZstdLog(file: LogFile, handle: FileHandle, sink: CallSink, onBytes?: (bytes: number) => void, onReset?: (lost: ParserState) => void): Promise<boolean> {
  const details = await handle.stat();
  if (!details.isFile()) return false;
  const initialOffset = file.offset;
  const changed = details.dev !== file.dev || details.ino !== file.ino || details.size !== file.size || details.mtimeMs !== file.mtime;
  if (details.dev !== file.dev || details.ino !== file.ino || details.size < file.offset) {
    onReset?.(file.state);
    file.offset = 0; file.partialBytes = 0; file.state = initialParser(file.path, file.parentSession, file.source);
  }
  // An incomplete or unreadable frame at the end, unchanged since the last read: nothing new to read.
  if (!changed && file.partialBytes > 0 && file.offset + file.partialBytes === details.size) return false;
  file.dev = details.dev; file.ino = details.ino; file.size = details.size; file.mtime = details.mtimeMs;
  if (file.offset >= details.size) { file.partialBytes = 0; return changed; }
  const decode = dshZstd.decode;
  // Asked again at every read, so the root keeps showing why the log is not counted.
  if (!decode) throw failure("ZSTD_UNAVAILABLE");
  // `buffer` holds the bytes from `base`; `position` is the start of the next frame.
  let base = file.offset, buffer = Buffer.alloc(0), position = file.offset, yieldedAt = performance.now();
  try {
    while (position < details.size) {
      const end = zstdFrameEnd(buffer, position - base);
      if (end === undefined) throw failure("CORRUPT_ZSTD_FRAME");
      if (end === null) {
        const held = base + buffer.length;
        if (held >= details.size) break; // the last frame is not complete yet
        if (held - position >= MAX_FRAME) throw failure("ZSTD_FRAME_TOO_LARGE");
        const want = Math.min(details.size - held, Math.max(CHUNK, held - position));
        const chunk = Buffer.allocUnsafe(want);
        let read = 0;
        while (read < want) { const { bytesRead } = await handle.read(chunk, read, want - read, held + read); if (!bytesRead) break; read += bytesRead; }
        onBytes?.(read);
        if (!read) break;
        buffer = Buffer.concat([buffer.subarray(position - base), chunk.subarray(0, read)]); base = position;
        continue;
      }
      let plain: Buffer;
      try { plain = decode(buffer.subarray(position - base, end), { maxOutputLength: MAX_PLAIN }); }
      catch { plain = Buffer.alloc(0); }
      for (let begin = 0; begin < plain.length;) {
        const newline = plain.indexOf(10, begin), stop = newline < 0 ? plain.length : newline;
        if (stop - begin <= MAX_LINE) parseDshLogLine(plain.toString("utf8", begin, stop), file, sink);
        begin = stop + 1;
      }
      // Yield only here, with the frame read whole: a checkpoint written meanwhile then never holds a frame half applied.
      position = base + end; file.offset = position;
      if (performance.now() - yieldedAt >= 20) { await yieldLoop(); yieldedAt = performance.now(); }
    }
  } finally { file.partialBytes = details.size - file.offset; }
  return changed || file.offset !== initialOffset;
}
