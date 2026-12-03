import { t } from "../shared/text";
import { isLoopbackHost } from "../shared/recap";
import { redactSecrets } from "./insight-analysis";

/** A config problem (bad URL, remote plain HTTP, missing key): the runner cannot run, not a failed run. */
export class OpenAiConfigError extends Error {
  constructor(message: string) { super(message); this.name = "OpenAiConfigError"; }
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
/** A recap answer is small; a body larger than this is not one. */
const MAX_RESPONSE_CHARS = 1024 * 1024;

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

export interface OpenAiRequestBody {
  model: string;
  messages: Array<{ role: "system" | "user"; content: string }>;
  max_tokens: number;
  temperature: number;
  reasoning_effort?: string;
}

export function openAiRequestBody(config: OpenAiRunnerConfig, systemPrompt: string, prompt: string, withReasoning: boolean): OpenAiRequestBody {
  const max = config.maxTokens ?? OPENAI_DEFAULT_MAX_TOKENS;
  return {
    model: config.model,
    messages: [{ role: "system", content: systemPrompt }, { role: "user", content: prompt }],
    max_tokens: Math.max(MIN_TOKENS, Math.min(MAX_TOKENS, Math.round(max))),
    temperature: 0.2,
    ...(withReasoning && config.reasoningEffort ? { reasoning_effort: config.reasoningEffort } : {}),
  };
}

export interface OpenAiRunInput {
  config: OpenAiRunnerConfig;
  prompt: string;
  systemPrompt: string;
  signal: AbortSignal;
  /** Tests: a fake fetch; production uses the global one. */
  fetchImpl?: typeof fetch;
}

/**
 * One recap over a direct OpenAI-compatible `/chat/completions`: no tools, no streaming, no redirects, one retry without
 * `reasoning_effort` when the endpoint says it does not know that field. Returns the model's message content (JSON text).
 */
export async function runOpenAiRecap(input: OpenAiRunInput): Promise<string> {
  const { config } = input;
  const endpoint = normalizeOpenAiBaseUrl(config.baseUrl);
  assertApiKey(endpoint, config.apiKey);
  const timeoutSeconds = Math.max(MIN_TIMEOUT_SECONDS, Math.min(MAX_TIMEOUT_SECONDS, config.timeoutSeconds ?? OPENAI_DEFAULT_TIMEOUT_SECONDS));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutSeconds * 1000);
  timer.unref?.();
  const onAbort = () => controller.abort();
  if (input.signal.aborted) controller.abort();
  else input.signal.addEventListener("abort", onAbort, { once: true });
  const send = async (withReasoning: boolean): Promise<{ status: number; ok: boolean; text: string }> => {
    const response = await (input.fetchImpl ?? fetch)(endpoint.endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}) },
      body: JSON.stringify(openAiRequestBody(config, input.systemPrompt, input.prompt, withReasoning)),
      redirect: "error",
      signal: controller.signal,
    });
    const text = await response.text();
    if (text.length > MAX_RESPONSE_CHARS) throw new Error(t("serverRecap.openaiBadResponse"));
    return { status: response.status, ok: response.ok, text };
  };
  try {
    let result = await send(Boolean(config.reasoningEffort));
    if (result.status === 400 && config.reasoningEffort && /reasoning/i.test(result.text)) result = await send(false);
    if (!result.ok) throw new Error(`HTTP ${result.status}: ${redactSecrets(result.text).slice(0, 200)}`);
    let parsed: unknown;
    try { parsed = JSON.parse(result.text); } catch { throw new Error(t("serverRecap.openaiBadResponse")); }
    const content = (parsed as { choices?: Array<{ message?: { content?: unknown } }> })?.choices?.[0]?.message?.content;
    if (typeof content !== "string" || !content.trim()) throw new Error(t("serverRecap.openaiBadResponse"));
    return content;
  } catch (error) {
    if (input.signal.aborted) throw new Error("aborted");
    if (controller.signal.aborted) throw new Error(t("serverRecap.openaiTimeout"));
    throw error;
  } finally {
    clearTimeout(timer);
    input.signal.removeEventListener("abort", onAbort);
  }
}
