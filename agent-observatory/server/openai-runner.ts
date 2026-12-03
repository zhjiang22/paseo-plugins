import { t } from "../shared/text";
import { isLoopbackHost } from "../shared/recap";
import { redactSecrets } from "./insight-analysis";

/** A config problem (bad URL, remote plain HTTP, missing key): the runner cannot run, not a failed run. */
export class OpenAiConfigError extends Error {
  constructor(message: string) { super(message); this.name = "OpenAiConfigError"; }
}

/** What went wrong in a call that reached for the endpoint. */
export type OpenAiFailure = "http" | "timeout" | "redirect" | "too_large" | "bad_response" | "empty" | "network";
/**
 * A call to the endpoint that failed. `reason` is short and safe to show in the settings: a localized sentence, or for an HTTP
 * error `HTTP <status>` with a little of the endpoint's own message, the key and other credentials removed. `name` holds only
 * the kind and the status, for the log line.
 */
export class OpenAiRunError extends Error {
  constructor(readonly failure: OpenAiFailure, readonly reason: string, readonly status?: number) {
    super(reason);
    this.name = `OpenAiRunError:${failure}${status ? ` ${status}` : ""}`;
  }
}

export interface OpenAiEndpoint {
  /** Normalized base URL, no trailing slash: what a saved key is bound to. */
  baseUrl: string;
  /** Where requests go: `{baseUrl}/chat/completions`. */
  endpoint: string;
  loopback: boolean;
}

export interface OpenAiRunnerConfig {
  baseUrl: string;
  model: string;
  apiKey: string | null;
  reasoningEffort?: string;
  maxTokens?: number;
  timeoutSeconds?: number;
}

export const OPENAI_DEFAULT_MAX_TOKENS = 2000;
export const OPENAI_DEFAULT_TIMEOUT_SECONDS = 30;
const MAX_TIMEOUT_SECONDS = 120, MIN_TIMEOUT_SECONDS = 5, MAX_TOKENS = 8192, MIN_TOKENS = 64;
/** A recap answer is small: a body larger than this is refused as it arrives, before it is all in memory. */
export const OPENAI_MAX_RESPONSE_BYTES = 1024 * 1024;
/** How much of an endpoint's own error message the settings show after `HTTP <status>`. */
const DETAIL_CHARACTERS = 120;

/** `localhost`, `127.0.0.0/8` and `::1`: the only hosts allowed plain HTTP (a local gateway such as Magpie). */
export const isLoopbackHostname = isLoopbackHost;

/**
 * The one URL rule set: http(s) only, no credentials and no query/hash, no trailing slash, and plain HTTP only for loopback.
 * A pasted `/chat/completions` suffix is dropped so the request is not sent to a doubled path.
 */
export function normalizeOpenAiBaseUrl(raw: string): OpenAiEndpoint {
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw new OpenAiConfigError(t("serverRecap.openaiBadUrl")); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new OpenAiConfigError(t("serverRecap.openaiBadUrl"));
  if (url.username || url.password || url.search || url.hash) throw new OpenAiConfigError(t("serverRecap.openaiBadUrl"));
  url.pathname = url.pathname.replace(/\/+$/, "");
  if (url.pathname.endsWith("/chat/completions")) url.pathname = url.pathname.slice(0, -"/chat/completions".length);
  url.pathname = url.pathname.replace(/\/+$/, "");
  const loopback = isLoopbackHostname(url.hostname);
  if (url.protocol === "http:" && !loopback) throw new OpenAiConfigError(t("serverRecap.openaiRemoteHttp"));
  const path = url.pathname === "/" ? "" : url.pathname;
  return { baseUrl: `${url.origin}${path}`, endpoint: `${url.origin}${path}/chat/completions`, loopback };
}

/** A key is required everywhere except a loopback gateway (which may be unauthenticated). */
export function assertApiKey(endpoint: OpenAiEndpoint, apiKey: string | null): void {
  if (!endpoint.loopback && !apiKey) throw new OpenAiConfigError(t("serverRecap.openaiKeyRequired"));
}

/**
 * A field the one retry after a 400 changes: `max_tokens` is sent as `max_completion_tokens`, `temperature` and
 * `reasoning_effort` are left out.
 */
export type OpenAiFix = "max_tokens" | "temperature" | "reasoning_effort";

export interface OpenAiRequestBody {
  model: string;
  messages: Array<{ role: "system" | "user"; content: string }>;
  max_tokens?: number;
  max_completion_tokens?: number;
  temperature?: number;
  reasoning_effort?: string;
}

/** The request: the recap prompt as system and user messages, capped tokens, no tools and no streaming, with `fixes` applied. */
export function openAiRequestBody(config: OpenAiRunnerConfig, systemPrompt: string, prompt: string, fixes: ReadonlySet<OpenAiFix> = new Set()): OpenAiRequestBody {
  const max = Math.max(MIN_TOKENS, Math.min(MAX_TOKENS, Math.round(config.maxTokens ?? OPENAI_DEFAULT_MAX_TOKENS)));
  return {
    model: config.model,
    messages: [{ role: "system", content: systemPrompt }, { role: "user", content: prompt }],
    ...(fixes.has("max_tokens") ? { max_completion_tokens: max } : { max_tokens: max }),
    ...(fixes.has("temperature") ? {} : { temperature: 0.2 }),
    ...(config.reasoningEffort && !fixes.has("reasoning_effort") ? { reasoning_effort: config.reasoningEffort } : {}),
  };
}

/**
 * What a 400 asks to change in `body`: each field its text names. A complaint about `max_tokens` marks one of OpenAI's
 * reasoning models (o-series, GPT-5: "Use 'max_completion_tokens' instead"). Those also refuse any temperature but the
 * default, yet say so only in the answer to the next request, so that retry leaves `temperature` out as well: one retry
 * is then enough for them.
 */
export function requestFixes(status: number, text: string, body: OpenAiRequestBody): Set<OpenAiFix> {
  const fixes = new Set<OpenAiFix>();
  if (status !== 400) return fixes;
  if (body.max_tokens !== undefined && /max_(?:completion_)?tokens/i.test(text)) {
    fixes.add("max_tokens");
    if (body.temperature !== undefined) fixes.add("temperature");
  }
  if (body.temperature !== undefined && /temperature/i.test(text)) fixes.add("temperature");
  if (body.reasoning_effort !== undefined && /reasoning[_ .]?effort/i.test(text)) fixes.add("reasoning_effort");
  return fixes;
}

/** Shared runs of this many characters make a word part of the key. */
const KEY_WINDOW = 8;
const sharesKey = (word: string, key: string) => {
  if (key.length < KEY_WINDOW) return word.includes(key);
  for (let index = 0; index + KEY_WINDOW <= key.length; index++) if (word.includes(key.slice(index, index + KEY_WINDOW))) return true;
  return false;
};
/**
 * An endpoint's own words with no credentials left: a word sharing 8 characters in a row with the key (the key, or a cut or
 * echoed piece of it) or holding a masked key (`sk-…****WXYZ`) is replaced, then everything `redactSecrets` finds and any
 * `Bearer` value.
 */
export function scrubEndpointText(text: string, apiKey: string | null): string {
  const key = apiKey?.trim() ?? "";
  const words = text.replace(/[^\s"'`]+/g, word => /\*{3,}|•/.test(word) || (key && sharesKey(word, key)) ? "[redacted]" : word);
  return redactSecrets(words).replace(/(\bBearer[ \t]+)(?!\[redacted\])[^\s"'`]+/gi, "$1[redacted]");
}

/** The message an OpenAI-style error body carries (`error.message`, a bare `error` or `message`); none for anything else. */
function endpointMessage(text: string): string {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return ""; }
  if (!parsed || typeof parsed !== "object") return "";
  const { error, message } = parsed as { error?: unknown; message?: unknown };
  const found = error && typeof error === "object" ? (error as { message?: unknown }).message : error ?? message;
  return typeof found === "string" ? found : "";
}

/** `HTTP 401` and at most 120 characters of what the endpoint said, scrubbed (an HTML page or other body adds nothing). */
export function httpReason(status: number, text: string, apiKey: string | null): string {
  let detail = scrubEndpointText(endpointMessage(text).slice(0, 1000), apiKey).replace(/\s+/g, " ").trim().replace(/[.。]+$/, "");
  if (detail.length > DETAIL_CHARACTERS) detail = `${detail.slice(0, DETAIL_CHARACTERS - 1)}…`;
  return detail ? `HTTP ${status}: ${detail}` : `HTTP ${status}`;
}

const tooLarge = () => new OpenAiRunError("too_large", t("serverRecap.openaiTooLarge"));
const discard = async (response: Response) => { await response.body?.cancel().catch(() => {}); };
/** The body as text, refused once it passes `limit` bytes: a larger declared length at once, otherwise as the bytes arrive. */
async function readCapped(response: Response, limit: number): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) { await discard(response); throw tooLarge(); }
  if (!response.body) return "";
  const reader = response.body.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) { await reader.cancel().catch(() => {}); throw tooLarge(); }
    chunks.push(value);
  }
  return Buffer.concat(chunks, size).toString("utf8");
}

/** The model's answer, `choices[0].message.content`; an empty one says whether `max_tokens` cut it off. */
function replyContent(text: string): string {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new OpenAiRunError("bad_response", t("serverRecap.openaiBadResponse")); }
  const choices = (parsed as { choices?: unknown } | null)?.choices, choice = Array.isArray(choices) ? choices[0] as { message?: { content?: unknown } | null; finish_reason?: unknown } : null;
  if (!choice || typeof choice !== "object") throw new OpenAiRunError("bad_response", t("serverRecap.openaiBadResponse"));
  const content = choice.message?.content;
  if (typeof content === "string" && content.trim()) return content;
  throw new OpenAiRunError("empty", choice.finish_reason === "length" ? t("serverRecap.openaiCutOff") : t("serverRecap.openaiEmpty"));
}

/** Could not connect, resolve or agree on TLS: with the system's error code when there is one (ECONNREFUSED, ENOTFOUND …). */
function networkReason(error: unknown): string {
  const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{1,39}$/.test(code) ? `${t("serverRecap.openaiNetwork")} (${code})` : t("serverRecap.openaiNetwork");
}

export interface OpenAiRunInput {
  config: OpenAiRunnerConfig;
  prompt: string;
  systemPrompt: string;
  signal: AbortSignal;
  /** Tests: a fake fetch; production uses the global one. */
  fetchImpl?: typeof fetch;
  /** Tests: a timeout under the 5-second minimum of `timeoutSeconds`. */
  timeoutMs?: number;
}

/**
 * One recap over a direct OpenAI-compatible `/chat/completions`: no tools, no streaming, redirects refused (never followed), at
 * most 1 MiB read, and all of it within the timeout. A 400 that names `max_tokens`, `temperature` or `reasoning_effort` is sent
 * once more with them fixed (`requestFixes`); that is the only retry. Returns the model's message content (JSON text); a
 * failed call throws an `OpenAiRunError` whose reason the settings can show.
 */
export async function runOpenAiRecap(input: OpenAiRunInput): Promise<string> {
  const { config } = input;
  const endpoint = normalizeOpenAiBaseUrl(config.baseUrl);
  assertApiKey(endpoint, config.apiKey);
  const timeoutMs = input.timeoutMs ?? Math.max(MIN_TIMEOUT_SECONDS, Math.min(MAX_TIMEOUT_SECONDS, config.timeoutSeconds ?? OPENAI_DEFAULT_TIMEOUT_SECONDS)) * 1000;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  timer.unref?.();
  const onAbort = () => controller.abort();
  if (input.signal.aborted) controller.abort();
  else input.signal.addEventListener("abort", onAbort, { once: true });
  const send = async (fixes: ReadonlySet<OpenAiFix>) => {
    const body = openAiRequestBody(config, input.systemPrompt, input.prompt, fixes);
    const response = await (input.fetchImpl ?? fetch)(endpoint.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}) },
      body: JSON.stringify(body),
      // A redirect comes back as it is and is refused: neither the key nor the conversation follows it anywhere.
      redirect: "manual",
      signal: controller.signal,
    });
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      await discard(response);
      throw new OpenAiRunError("redirect", t("serverRecap.openaiRedirect", { status: response.status }), response.status);
    }
    return { status: response.status, ok: response.ok, text: await readCapped(response, OPENAI_MAX_RESPONSE_BYTES), body };
  };
  try {
    let result = await send(new Set());
    const fixes = requestFixes(result.status, result.text, result.body);
    // The only retry: whatever its own answer names is left to fail with its reason.
    if (fixes.size) result = await send(fixes);
    if (!result.ok) throw new OpenAiRunError("http", httpReason(result.status, result.text, config.apiKey), result.status);
    return replyContent(result.text);
  } catch (error) {
    if (input.signal.aborted) throw new Error("aborted");
    if (timedOut) throw new OpenAiRunError("timeout", t("serverRecap.openaiTimeout"));
    if (error instanceof OpenAiRunError) throw error;
    if (error instanceof TypeError) throw new OpenAiRunError("network", networkReason(error));
    throw error;
  } finally {
    clearTimeout(timer);
    input.signal.removeEventListener("abort", onAbort);
  }
}
