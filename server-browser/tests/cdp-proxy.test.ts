import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { BrowserManager } from '../server/browser-manager';

// A dedicated temporary profile and a local stand-in proxy that answers every request with 502. No Paseo daemon, installed
// plugin, real account or existing browser is touched. The proxy variables change only in this file's own test process.
const PROXY_VARIABLES = ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY', 'no_proxy', 'NO_PROXY'];

test('the browser starts when the daemon environment sends HTTP through a proxy that cannot reach this host', { timeout: 60000 }, async t => {
  const proxied: string[] = [];
  const proxy = createServer((request, response) => { proxied.push(`${request.method} ${request.url}`); response.writeHead(502).end(); });
  proxy.on('connect', (request, socket) => { proxied.push(`CONNECT ${request.url}`); socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); });
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
  const saved = new Map(PROXY_VARIABLES.map(name => [name, process.env[name]]));
  const dataRoot = await mkdtemp(path.join(tmpdir(), 'browser-proxy-test-')), manager = new BrowserManager({ dataRoot });
  t.after(async () => {
    await manager.close();
    for (const [name, value] of saved) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    proxy.closeAllConnections();
    await new Promise(resolve => proxy.close(resolve));
    await rm(dataRoot, { recursive: true, force: true });
  });
  // As on a host whose daemon has http_proxy set and a no_proxy that does not list 127.0.0.1.
  const address = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  for (const name of PROXY_VARIABLES) delete process.env[name];
  for (const name of ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY']) process.env[name] = address;

  await manager.start('workspace');
  assert.equal((await manager.state('workspace')).status, 'running');
  // Given http://127.0.0.1:<port>, Playwright asked /json/version through the proxy and the start failed on its answer. The
  // daemon now connects to the WebSocket address Chromium writes to DevToolsActivePort, which no proxy sees.
  assert.deepEqual(proxied.filter(line => line.includes('/json/')), []);
});
