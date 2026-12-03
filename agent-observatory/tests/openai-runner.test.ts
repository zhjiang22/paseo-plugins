import assert from "node:assert/strict";
import test from "node:test";
import { assertApiKey, isLoopbackHostname, normalizeOpenAiBaseUrl, openAiRequestBody, runOpenAiRecap, type OpenAiRunnerConfig } from "../server/openai-runner";

const LOCAL: OpenAiRunnerConfig = { baseUrl: "http://127.0.0.1:3425/v1", model: "opencode-go/deepseek-v4.1-flash", apiKey: null };
const answer = JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: "进度", next: null, reply: null }) } }] });
const response = (body: unknown, status = 200) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("base URLs: trailing slashes and a pasted /chat/completions are normalized, loopback keeps plain HTTP", () => {
  assert.deepEqual(normalizeOpenAiBaseUrl("http://127.0.0.1:3425/v1/"), { baseUrl: "http://127.0.0.1:3425/v1", endpoint: "http://127.0.0.1:3425/v1/chat/completions", loopback: true });
  assert.equal(normalizeOpenAiBaseUrl("http://127.0.0.1:3425/v1/chat/completions").baseUrl, "http://127.0.0.1:3425/v1");
  assert.equal(normalizeOpenAiBaseUrl("https://api.example.com/v1").loopback, false);
  assert.equal(normalizeOpenAiBaseUrl("https://api.example.com/v1/chat/completions/").endpoint, "https://api.example.com/v1/chat/completions");
});

test("loopback means localhost, 127.0.0.0/8 and ::1 only", () => {
  for (const host of ["localhost", "127.0.0.1", "127.8.9.10", "::1", "[::1]"]) assert.equal(isLoopbackHostname(host), true, host);
  for (const host of ["192.168.1.2", "10.0.0.1", "example.com", "localhost.example.com"]) assert.equal(isLoopbackHostname(host), false, host);
});

test("remote plain HTTP, credentials, query strings and hashes are refused", () => {
  assert.throws(() => normalizeOpenAiBaseUrl("http://api.example.com/v1"), /HTTPS/);
  assert.throws(() => normalizeOpenAiBaseUrl("http://192.168.1.2:3425/v1"), /HTTPS/);
  assert.throws(() => normalizeOpenAiBaseUrl("https://alice:secret@api.example.com/v1"), /无效|Invalid/);
  assert.throws(() => normalizeOpenAiBaseUrl("https://api.example.com/v1?x=1"), /无效|Invalid/);
  assert.throws(() => normalizeOpenAiBaseUrl("https://api.example.com/v1#x"), /无效|Invalid/);
  assert.throws(() => normalizeOpenAiBaseUrl("ftp://api.example.com/v1"), /无效|Invalid/);
  assert.throws(() => normalizeOpenAiBaseUrl("not a url"), /无效|Invalid/);
});

test("a key is required for every non-loopback endpoint, and optional for loopback", () => {
  assert.throws(() => assertApiKey(normalizeOpenAiBaseUrl("https://api.example.com/v1"), null), /API Key|API key/);
  assert.doesNotThrow(() => assertApiKey(normalizeOpenAiBaseUrl("https://api.example.com/v1"), "sk-test"));
  assert.doesNotThrow(() => assertApiKey(normalizeOpenAiBaseUrl("http://127.0.0.1:3425/v1"), null));
});

test("the request body: capped max_tokens, no tools or stream, reasoning_effort only when asked", () => {
  const body = openAiRequestBody(LOCAL, "system", "prompt", false);
  assert.equal(body.max_tokens, 2000); assert.equal(body.temperature, 0.2); assert.equal(body.reasoning_effort, undefined);
  assert.deepEqual(body.messages.map(message => message.role), ["system", "user"]);
  assert.equal("tools" in body, false); assert.equal("stream" in body, false);
  assert.equal(openAiRequestBody({ ...LOCAL, maxTokens: 1 }, "s", "p", false).max_tokens, 64);
  assert.equal(openAiRequestBody({ ...LOCAL, maxTokens: 99999 }, "s", "p", false).max_tokens, 8192);
  assert.equal(openAiRequestBody({ ...LOCAL, reasoningEffort: "high" }, "s", "p", true).reasoning_effort, "high");
});

test("a loopback call sends the prompt without a key, no redirects, and returns the message content", async () => {
  let seen: { url: string; init: RequestInit } | null = null;
  const content = await runOpenAiRecap({ config: LOCAL, prompt: "prompt", systemPrompt: "system", signal: new AbortController().signal,
    fetchImpl: (async (url: string, init: RequestInit) => { seen = { url, init }; return response(answer); }) as unknown as typeof fetch });
  assert.match(content, /"summary"/);
  assert.ok(seen);
  const request = seen as { url: string; init: RequestInit };
  assert.equal(request.url, "http://127.0.0.1:3425/v1/chat/completions");
  assert.equal(request.init.redirect, "error");
  assert.equal((request.init.headers as Record<string, string>).authorization, undefined);
  const body = JSON.parse(String(request.init.body));
  assert.equal(body.model, LOCAL.model); assert.equal(body.max_tokens, 2000); assert.equal(body.tools, undefined);
});

test("a saved key goes in the Authorization header and is never in the URL", async () => {
  let init: RequestInit | null = null;
  await runOpenAiRecap({ config: { ...LOCAL, apiKey: "test-key-123456" }, prompt: "p", systemPrompt: "s", signal: new AbortController().signal,
    fetchImpl: (async (_url: string, options: RequestInit) => { init = options; return response(answer); }) as unknown as typeof fetch });
  assert.equal((init as unknown as { headers: Record<string, string> }).headers.authorization, "Bearer test-key-123456");
});

test("an endpoint that rejects reasoning_effort is retried once without it", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const content = await runOpenAiRecap({ config: { ...LOCAL, reasoningEffort: "high" }, prompt: "p", systemPrompt: "s", signal: new AbortController().signal,
    fetchImpl: (async (_url: string, options: RequestInit) => {
      const body = JSON.parse(String(options.body)); bodies.push(body);
      return bodies.length === 1 ? response({ error: { message: "unknown field: reasoning_effort" } }, 400) : response(answer);
    }) as unknown as typeof fetch });
  assert.match(content, /"summary"/);
  assert.equal(bodies.length, 2); assert.equal(bodies[0]!.reasoning_effort, "high"); assert.equal(bodies[1]!.reasoning_effort, undefined);
});

test("an HTTP error, invalid JSON and an empty answer are failures; none repeats the key", async () => {
  const config = { ...LOCAL, apiKey: "test-key-abcdefgh" };
  await assert.rejects(() => runOpenAiRecap({ config, prompt: "p", systemPrompt: "s", signal: new AbortController().signal,
    fetchImpl: (async () => response({ error: "nope" }, 500)) as unknown as typeof fetch }), (error: Error) => /HTTP 500/.test(error.message) && !error.message.includes("test-key-abcdefgh"));
  await assert.rejects(() => runOpenAiRecap({ config, prompt: "p", systemPrompt: "s", signal: new AbortController().signal,
    fetchImpl: (async () => response("not json")) as unknown as typeof fetch }), /JSON/);
  await assert.rejects(() => runOpenAiRecap({ config, prompt: "p", systemPrompt: "s", signal: new AbortController().signal,
    fetchImpl: (async () => response({ choices: [{ message: { content: "" } }] })) as unknown as typeof fetch }), /JSON/);
});

test("a response larger than 1 MiB is refused", async () => {
  await assert.rejects(() => runOpenAiRecap({ config: LOCAL, prompt: "p", systemPrompt: "s", signal: new AbortController().signal,
    fetchImpl: (async () => response("x".repeat(1024 * 1024 + 1))) as unknown as typeof fetch }), /JSON/);
});

test("an aborted caller stops the request", async () => {
  const controller = new AbortController();
  const pending = runOpenAiRecap({ config: LOCAL, prompt: "p", systemPrompt: "s", signal: controller.signal,
    fetchImpl: ((_url: string, options: RequestInit) => new Promise((_resolve, reject) => {
      options.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    })) as unknown as typeof fetch });
  controller.abort();
  await assert.rejects(pending, /aborted/);
});
