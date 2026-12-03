import assert from "node:assert/strict";
import test from "node:test";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { assertApiKey, httpReason, isLoopbackHostname, normalizeOpenAiBaseUrl, openAiRequestBody, OpenAiRunError, requestFixes, runOpenAiRecap, scrubEndpointText,
  type OpenAiRunnerConfig } from "../server/openai-runner";
import { isUsableApiKey, previewApiKey } from "../server/recap-secret";

const LOCAL: OpenAiRunnerConfig = { baseUrl: "http://127.0.0.1:3425/v1", model: "opencode-go/deepseek-v4.1-flash", apiKey: null };
const answer = JSON.stringify({ choices: [{ message: { content: JSON.stringify({ summary: "进度", next: null, reply: null }) } }] });
const response = (body: unknown, status = 200) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

test("base URLs: trailing slashes and a pasted /chat/completions are normalized, loopback keeps plain HTTP", () => {
  assert.deepEqual(normalizeOpenAiBaseUrl("http://127.0.0.1:3425/v1/"), { baseUrl: "http://127.0.0.1:3425/v1", endpoint: "http://127.0.0.1:3425/v1/chat/completions", loopback: true });
  assert.equal(normalizeOpenAiBaseUrl("http://127.0.0.1:3425/v1/chat/completions").baseUrl, "http://127.0.0.1:3425/v1");
  assert.equal(normalizeOpenAiBaseUrl("https://api.example.com/v1").loopback, false);
  assert.equal(normalizeOpenAiBaseUrl("https://api.example.com/v1/chat/completions/").endpoint, "https://api.example.com/v1/chat/completions");
});

test("loopback means localhost, 127.0.0.0/8 and ::1 only; a name under .localhost is not loopback", () => {
  for (const host of ["localhost", "LOCALHOST", "127.0.0.1", "127.8.9.10", "127.255.255.255", "::1", "[::1]"]) assert.equal(isLoopbackHostname(host), true, host);
  for (const host of ["192.168.1.2", "10.0.0.1", "0.0.0.0", "example.com", "localhost.example.com", "gateway.localhost", "a.b.localhost", "localhost.", "127.0.0.256", "128.0.0.1", "::2", "::ffff:127.0.0.1"])
    assert.equal(isLoopbackHostname(host), false, host);
  // As the URL parser hands them over: `127.1` becomes 127.0.0.1, and IPv6 comes in brackets.
  assert.equal(normalizeOpenAiBaseUrl("http://127.1:3425/v1").loopback, true);
  assert.equal(normalizeOpenAiBaseUrl("http://[::1]:3425/v1").loopback, true);
  assert.equal(normalizeOpenAiBaseUrl("http://LocalHost:3425/v1").loopback, true);
  for (const url of ["http://gateway.localhost:3425/v1", "http://x.localhost/v1", "http://[::ffff:127.0.0.1]:3425/v1"]) assert.throws(() => normalizeOpenAiBaseUrl(url), /HTTPS/, url);
  assert.equal(normalizeOpenAiBaseUrl("https://gateway.localhost/v1").loopback, false);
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
  const body = openAiRequestBody(LOCAL, "system", "prompt");
  assert.equal(body.max_tokens, 2000); assert.equal(body.temperature, 0.2); assert.equal(body.reasoning_effort, undefined);
  assert.deepEqual(body.messages.map(message => message.role), ["system", "user"]);
  assert.equal("tools" in body, false); assert.equal("stream" in body, false);
  assert.equal(openAiRequestBody({ ...LOCAL, maxTokens: 1 }, "s", "p").max_tokens, 64);
  assert.equal(openAiRequestBody({ ...LOCAL, maxTokens: 99999 }, "s", "p").max_tokens, 8192);
  assert.equal(openAiRequestBody({ ...LOCAL, reasoningEffort: "high" }, "s", "p").reasoning_effort, "high");
  // The fixes a 400 asks for: max_tokens renamed, temperature and reasoning_effort left out.
  const fixed = openAiRequestBody({ ...LOCAL, maxTokens: 3000, reasoningEffort: "high" }, "s", "p", new Set(["max_tokens", "temperature", "reasoning_effort"]));
  assert.deepEqual(Object.keys(fixed).sort(), ["max_completion_tokens", "messages", "model"]);
  assert.equal(fixed.max_completion_tokens, 3000);
});

test("a loopback call sends the prompt without a key, no redirects, and returns the message content", async () => {
  let seen: { url: string; init: RequestInit } | null = null;
  const content = await runOpenAiRecap({ config: LOCAL, prompt: "prompt", systemPrompt: "system", signal: new AbortController().signal,
    fetchImpl: (async (url: string, init: RequestInit) => { seen = { url, init }; return response(answer); }) as unknown as typeof fetch });
  assert.match(content, /"summary"/);
  assert.ok(seen);
  const request = seen as { url: string; init: RequestInit };
  assert.equal(request.url, "http://127.0.0.1:3425/v1/chat/completions");
  // Redirects come back unfollowed and are refused (the real-server test below shows the target never hears of it).
  assert.equal(request.init.redirect, "manual");
  assert.equal((request.init.headers as Record<string, string>).authorization, undefined);
  const body = JSON.parse(String(request.init.body));
  assert.equal(body.model, LOCAL.model); assert.equal(body.max_tokens, 2000); assert.equal(body.tools, undefined);
});

test("a saved key goes in the Authorization header and is never in the URL", async () => {
  let init: RequestInit | null = null;
  await runOpenAiRecap({ config: { ...LOCAL, apiKey: "test-key-not-a-secret" }, prompt: "p", systemPrompt: "s", signal: new AbortController().signal,
    fetchImpl: (async (_url: string, options: RequestInit) => { init = options; return response(answer); }) as unknown as typeof fetch });
  assert.equal((init as unknown as { headers: Record<string, string> }).headers.authorization, "Bearer test-key-not-a-secret");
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
    fetchImpl: (async () => response({ choices: [{ message: { content: "" } }] })) as unknown as typeof fetch }), (error: OpenAiRunError) => error.failure === "empty" && error.reason === "模型没有返回文字");
  // A reasoning model that spent max_tokens thinking says so.
  await assert.rejects(() => runOpenAiRecap({ config, prompt: "p", systemPrompt: "s", signal: new AbortController().signal,
    fetchImpl: (async () => response({ choices: [{ message: { content: null }, finish_reason: "length" }] })) as unknown as typeof fetch }), (error: OpenAiRunError) => error.failure === "empty" && /max_tokens/.test(error.reason));
});

test("a response larger than 1 MiB is refused", async () => {
  await assert.rejects(() => runOpenAiRecap({ config: LOCAL, prompt: "p", systemPrompt: "s", signal: new AbortController().signal,
    fetchImpl: (async () => response("x".repeat(1024 * 1024 + 1))) as unknown as typeof fetch }), (error: OpenAiRunError) => error.failure === "too_large" && /1 MiB/.test(error.reason));
  // Exactly 1 MiB is still read (and then is not an answer).
  await assert.rejects(() => runOpenAiRecap({ config: LOCAL, prompt: "p", systemPrompt: "s", signal: new AbortController().signal,
    fetchImpl: (async () => response("x".repeat(1024 * 1024))) as unknown as typeof fetch }), (error: OpenAiRunError) => error.failure === "bad_response");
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

test("a 400 naming max_tokens marks a reasoning model: the one retry renames it and leaves temperature out too", () => {
  const body = openAiRequestBody({ ...LOCAL, reasoningEffort: "low" }, "s", "p");
  // OpenAI's o-series and GPT-5 words, max_tokens first; temperature would only be named in the next answer.
  const maxTokens = JSON.stringify({ error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.", type: "invalid_request_error", param: "max_tokens", code: "unsupported_parameter" } });
  assert.deepEqual([...requestFixes(400, maxTokens, body)].sort(), ["max_tokens", "temperature"]);
  const temperature = JSON.stringify({ error: { message: "Unsupported value: 'temperature' does not support 0.2 with this model. Only the default (1) value is supported.", param: "temperature" } });
  assert.deepEqual([...requestFixes(400, temperature, body)], ["temperature"]);
  assert.deepEqual([...requestFixes(400, JSON.stringify({ error: { message: "Unrecognized request argument supplied: reasoning_effort" } }), body)], ["reasoning_effort"]);
  // Not a 400, nothing named, or a field the request no longer has: no retry.
  assert.equal(requestFixes(401, maxTokens, body).size, 0);
  assert.equal(requestFixes(500, temperature, body).size, 0);
  assert.equal(requestFixes(400, JSON.stringify({ error: { message: "The model `gpt-9` does not exist" } }), body).size, 0);
  const retried = openAiRequestBody(LOCAL, "s", "p", new Set(["max_tokens", "temperature"]));
  assert.equal(requestFixes(400, maxTokens, retried).size, 0);
  assert.equal(requestFixes(400, temperature, retried).size, 0);
});

test("a reasoning model is answered after one retry; a retry that is refused again is not retried a second time", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const reasoningModel = (async (_url: string, options: RequestInit) => {
    const body = JSON.parse(String(options.body)); bodies.push(body);
    if ("max_tokens" in body) return response({ error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead." } }, 400);
    if ("temperature" in body) return response({ error: { message: "Unsupported value: 'temperature' does not support 0.2 with this model." } }, 400);
    return response(answer);
  }) as unknown as typeof fetch;
  const content = await runOpenAiRecap({ config: { ...LOCAL, model: "gpt-5-mini", maxTokens: 4000 }, prompt: "p", systemPrompt: "s", signal: new AbortController().signal, fetchImpl: reasoningModel });
  assert.match(content, /"summary"/);
  assert.equal(bodies.length, 2);
  assert.deepEqual([bodies[0]!.max_tokens, bodies[0]!.temperature], [4000, 0.2]);
  assert.deepEqual([bodies[1]!.max_completion_tokens, "max_tokens" in bodies[1]!, "temperature" in bodies[1]!], [4000, false, false]);
  // An endpoint that refuses whatever it gets: two requests, then the failure with its reason.
  let calls = 0;
  await assert.rejects(() => runOpenAiRecap({ config: LOCAL, prompt: "p", systemPrompt: "s", signal: new AbortController().signal,
    fetchImpl: (async () => { calls++; return response({ error: { message: "temperature must be between 0 and 0.1" } }, 400); }) as unknown as typeof fetch }),
  (error: OpenAiRunError) => error.failure === "http" && error.reason === "HTTP 400: temperature must be between 0 and 0.1");
  assert.equal(calls, 2);
  // A 400 that names no field is not retried.
  calls = 0;
  await assert.rejects(() => runOpenAiRecap({ config: LOCAL, prompt: "p", systemPrompt: "s", signal: new AbortController().signal,
    fetchImpl: (async () => { calls++; return response({ error: { message: "The model `gpt-9` does not exist" } }, 400); }) as unknown as typeof fetch }), /HTTP 400: The model `gpt-9` does not exist/);
  assert.equal(calls, 1);
});

test("an error's reason is short and never carries the key, a piece of it, a masked key or a Bearer value", () => {
  const key = "sk-proj-AbCdEfGh0123456789WXYZ";
  const said = (message: string) => JSON.stringify({ error: { message } });
  assert.equal(httpReason(401, said(`Incorrect API key provided: ${key}. You can find your API key at https://platform.openai.com/account/api-keys.`), key),
    "HTTP 401: Incorrect API key provided: [redacted] You can find your API key at https://platform.openai.com/account/api-keys");
  for (const echoed of [key.slice(0, 12), key.slice(6, 20), `${key.slice(0, 8)}****************WXYZ`, "sk-abc*****wxyz", `Bearer ${key}`, `Bearer short`]) {
    const reason = httpReason(401, said(`bad key "${echoed}"`), key);
    assert.match(reason, /^HTTP 401: bad key /, echoed);
    assert.equal(reason.includes(echoed.replace(/^Bearer /, "")), false, echoed);
    for (let index = 0; index + 8 <= key.length; index++) assert.equal(reason.includes(key.slice(index, index + 8)), false, `${echoed}: ${key.slice(index, index + 8)}`);
  }
  // Keys of other services the endpoint might quote, through redactSecrets.
  assert.equal(scrubEndpointText("upstream said sk-ant-api03-ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ", null).includes("ZZZZZZZZ"), false);
  // At most 120 characters after the status; an HTML page or a body without a message gives the status alone.
  const long = httpReason(429, said("Rate limit reached. ".repeat(40)), key);
  assert.ok(long.length <= "HTTP 429: ".length + 120, long);
  assert.match(long, /…$/);
  assert.equal(httpReason(502, "<html><body>Bad gateway</body></html>", key), "HTTP 502");
  assert.equal(httpReason(503, said(""), key), "HTTP 503");
  assert.equal(httpReason(500, JSON.stringify({ error: "nope" }), key), "HTTP 500: nope");
});

test("the key's preview shows at most its last 4 characters, and a masked value is not a key", () => {
  assert.equal(previewApiKey("sk-test-0123456789abcdefWXYZ"), "••••WXYZ");
  assert.equal(previewApiKey("0123456789abcdef"), "••••cdef");
  // A short key shows nothing of itself: 4 characters would be a large part of it (a 10-character key showed 8 before).
  for (const key of ["abcdefghij", "0123456789abcde", "abc"]) assert.equal(previewApiKey(key), "••••", key);
  for (const key of ["sk-test-0123456789abcdefWXYZ", "abcdefghij"]) assert.equal(previewApiKey(key).replace(/^••••/, "").length <= 4, true);
  for (const key of ["sk-proj-abc_123.XYZ", "a", "token-with-dashes"]) assert.equal(isUsableApiKey(key), true, key);
  for (const key of ["••••WXYZ", "••••", "sk-p…WXYZ", "sk-proj-****WXYZ", "two words", "tab\there", "line\nbreak", "ключ"]) assert.equal(isUsableApiKey(key), false, key);
});

// Real requests over loopback HTTP, against a server the test runs.
interface Seen { method: string; url: string; headers: IncomingHttpHeaders; body: string }
async function serve(handler: (request: IncomingMessage, response: ServerResponse, body: string) => void) {
  const requests: Seen[] = [], sockets = new Set<Socket>(), closed: Seen[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", chunk => { body += chunk; });
    request.on("end", () => {
      const seen = { method: request.method ?? "", url: request.url ?? "", headers: request.headers, body };
      requests.push(seen);
      response.on("close", () => closed.push(seen));
      handler(request, response, body);
    });
  });
  server.on("connection", socket => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { port, baseUrl: `http://127.0.0.1:${port}/v1`, requests, closed,
    close: () => new Promise<void>(resolve => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }) };
}
const run = (config: OpenAiRunnerConfig, timeoutMs?: number) => runOpenAiRecap({ config, prompt: "the prompt", systemPrompt: "the system prompt", signal: new AbortController().signal, ...(timeoutMs ? { timeoutMs } : {}) });
const failure = (kind: OpenAiRunError["failure"], check: (error: OpenAiRunError) => boolean = () => true) => (error: unknown) => error instanceof OpenAiRunError && error.failure === kind && check(error);

test("real loopback HTTP: the request a gateway gets, and its answer", async () => {
  const gateway = await serve((_request, response) => { response.writeHead(200, { "content-type": "application/json" }); response.end(answer); });
  try {
    const content = await run({ ...LOCAL, baseUrl: `${gateway.baseUrl}/`, apiKey: "sk-local-0123456789WXYZ", reasoningEffort: "low" });
    assert.match(content, /"summary"/);
    assert.equal(gateway.requests.length, 1);
    const [seen] = gateway.requests;
    assert.deepEqual([seen!.method, seen!.url, seen!.headers.authorization, seen!.headers["content-type"]], ["POST", "/v1/chat/completions", "Bearer sk-local-0123456789WXYZ", "application/json"]);
    const body = JSON.parse(seen!.body);
    assert.deepEqual(body, { model: LOCAL.model, messages: [{ role: "system", content: "the system prompt" }, { role: "user", content: "the prompt" }], max_tokens: 2000, temperature: 0.2, reasoning_effort: "low" });
  } finally { await gateway.close(); }
});

test("real loopback HTTP: a redirect is refused and never followed, so neither the key nor the prompt goes on", async () => {
  const target = await serve((_request, response) => { response.writeHead(200, { "content-type": "application/json" }); response.end(answer); });
  let status = 0;
  const gateway = await serve((_request, response) => { response.writeHead(status, { location: `${target.baseUrl}/chat/completions` }); response.end(); });
  try {
    for (status of [301, 302, 303, 307, 308]) {
      await assert.rejects(run({ ...LOCAL, baseUrl: gateway.baseUrl, apiKey: "sk-local-0123456789WXYZ" }),
        failure("redirect", error => error.status === status && error.reason.includes(`HTTP ${status}`)), String(status));
    }
    assert.equal(gateway.requests.length, 5, "one request per redirect, no retry");
    assert.equal(target.requests.length, 0, "the redirect's target never hears of it");
  } finally { await gateway.close(); await target.close(); }
});

test("real loopback HTTP: a body over 1 MiB is refused as it streams in, and a larger declared length at once", async () => {
  // 1 MiB and a byte, then the response stays open: reading it whole before the check would wait for the timeout.
  const streaming = await serve((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    for (let sent = 0; sent <= 1024 * 1024; sent += 64 * 1024) response.write("x".repeat(64 * 1024));
  });
  const declared = await serve((_request, response) => { response.writeHead(200, { "content-type": "application/json", "content-length": String(2 * 1024 * 1024) }); response.flushHeaders(); });
  try {
    for (const gateway of [streaming, declared]) {
      const started = Date.now();
      await assert.rejects(run({ ...LOCAL, baseUrl: gateway.baseUrl }, 10_000), failure("too_large"));
      assert.ok(Date.now() - started < 5_000, `refused without waiting for the timeout (${Date.now() - started} ms)`);
      // The client hangs up instead of reading on.
      await until(() => gateway.closed.length === 1, "the connection closed");
    }
  } finally { await streaming.close(); await declared.close(); }
});

test("real loopback HTTP: no answer, or an answer that stalls halfway, ends at the timeout and hangs up", async () => {
  const silent = await serve(() => { /* never answers */ });
  const stalling = await serve((_request, response) => { response.writeHead(200, { "content-type": "application/json" }); response.write('{"choices":[{"message":'); });
  try {
    for (const gateway of [silent, stalling]) {
      const started = Date.now();
      await assert.rejects(run({ ...LOCAL, baseUrl: gateway.baseUrl }, 300), failure("timeout", error => error.reason === "请求超时"));
      const took = Date.now() - started;
      assert.ok(took >= 250 && took < 3_000, `${took} ms`);
      await until(() => gateway.closed.length === 1, "the connection closed");
    }
  } finally { await silent.close(); await stalling.close(); }
});

test("real loopback HTTP: an error status gives a short reason without the key; a closed port names the system error", async () => {
  const key = "sk-local-0123456789WXYZ";
  const gateway = await serve((request, response) => {
    response.writeHead(401, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${String(request.headers.authorization).replace(/^Bearer /, "")}.`, type: "invalid_request_error" } }));
  });
  try {
    await assert.rejects(run({ ...LOCAL, baseUrl: gateway.baseUrl, apiKey: key }), failure("http", error => error.reason === "HTTP 401: Incorrect API key provided: [redacted]" && error.status === 401 && !error.message.includes(key)));
    assert.equal(gateway.requests.length, 1, "a 401 is not retried");
  } finally { await gateway.close(); }
  // The same port, now closed.
  await assert.rejects(run({ ...LOCAL, baseUrl: gateway.baseUrl }), failure("network", error => /\(ECONNREFUSED\)$/.test(error.reason)));
});

const until = async (check: () => boolean, what: string, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.fail(`timed out waiting for ${what}`);
};
