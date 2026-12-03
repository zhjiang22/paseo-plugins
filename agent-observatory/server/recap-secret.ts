import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * The OpenAI-compatible recap endpoint's API key: a host-local sidecar next to recaps.json, never part of the host settings
 * that clients read. `baseUrl` binds the key to the endpoint it was saved for, so changing the endpoint cannot send the old
 * key somewhere else. The file is written 0600 and replaced atomically.
 */
export const RECAP_SECRET_FILE = "recap-openai-key.json";
export interface RecapSecret { version: 1; baseUrl: string; apiKey: string }

export const recapSecretPath = (directory: string) => join(directory, RECAP_SECRET_FILE);

/** The stored key, or null when the file is missing, unreadable or not ours. */
export async function readRecapSecret(directory: string): Promise<RecapSecret | null> {
  try {
    const parsed = JSON.parse(await readFile(recapSecretPath(directory), "utf8")) as Partial<RecapSecret>;
    if (parsed.version !== 1 || typeof parsed.baseUrl !== "string" || typeof parsed.apiKey !== "string" || !parsed.apiKey) return null;
    return { version: 1, baseUrl: parsed.baseUrl, apiKey: parsed.apiKey };
  } catch { return null; }
}

/** Store a key for one normalized base URL; the temporary file is 0600 before the rename, so the key is never world-readable. */
export async function writeRecapSecret(directory: string, baseUrl: string, apiKey: string): Promise<RecapSecret> {
  const secret: RecapSecret = { version: 1, baseUrl, apiKey };
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const target = recapSecretPath(directory), temporary = `${target}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(secret), { mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, target);
  return secret;
}

export async function clearRecapSecret(directory: string): Promise<void> {
  await rm(recapSecretPath(directory), { force: true }).catch(() => {});
}

/** The key valid for this normalized base URL; a key saved for another endpoint is never used. */
export function keyForBaseUrl(secret: RecapSecret | null, normalizedBaseUrl: string): string | null {
  return secret && secret.baseUrl === normalizedBaseUrl ? secret.apiKey : null;
}

/** A key this long or longer shows its last 4 characters in the preview; a shorter one shows none. */
const PREVIEW_MIN_LENGTH = 16;
/**
 * A masked preview safe to send to clients: at most the last 4 characters (`••••WXYZ`), and none of a key under 16
 * characters, where 4 would be a large part of it.
 */
export function previewApiKey(apiKey: string): string {
  const key = apiKey.trim();
  return key.length >= PREVIEW_MIN_LENGTH ? `••••${key.slice(-4)}` : "••••";
}

/**
 * Whether `apiKey` can be a real key: printable ASCII without spaces (it goes in an HTTP header), and not a masked value such
 * as this plugin's preview (`••••WXYZ`) or a provider's (`sk-…****WXYZ`). A masked value sent back must never replace the key.
 */
export function isUsableApiKey(apiKey: string): boolean {
  return /^[\x21-\x7e]+$/.test(apiKey) && !/\*{3,}/.test(apiKey);
}
