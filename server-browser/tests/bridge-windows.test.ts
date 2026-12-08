import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { bridgeScript } from '../server/bridge-source';
import { BUDGETS } from '../server/budgets';
import { isBrowserCommandLine, ownedCommandLineScript } from '../server/windows-process';

// The bridge's Windows check, run on this host. A preload makes the bridge process alone say it is on Windows and gives it
// a clock that stands still until the test moves it. %SystemRoot% leads to a stand-in for powershell.exe: it notes each run
// and its arguments, then prints the command line the test chose. The "Chromium" is a plain process without any Profile
// argument, so the /proc check would refuse it. On real Windows the stand-ins cannot run.
const skip = process.platform === 'win32';
const fakeMcp = `import {createInterface} from 'node:readline';
createInterface({input:process.stdin}).on('line',line=>{const message=JSON.parse(line);if(message.id===undefined)return;
process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:message.id,result:message.method==='initialize'?{protocolVersion:'2025-03-26',capabilities:{},serverInfo:{name:'fake',version:'1'}}:{}})+'\\n');});`;
const initialize = { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } };
const debugging = '--remote-debugging-address=127.0.0.1';
const notepad = '"C:\\Windows\\System32\\notepad.exe" notes.txt';
const commandLine = (...extra: string[]) => ['"C:\\Program Files\\chrome-headless-shell.exe"', '--headless', ...extra, 'about:blank'].join(' ');
const NOT_RUNNING = /服务器浏览器尚未启动或正在恢复/;

// The default folder has a space in its path, as under C:\Users\First Last: Node then quotes the whole --user-data-dir argument.
async function fixture(t: TestContext, folder = 'paseo bridge windows ') {
  const root = await mkdtemp(path.join(tmpdir(), folder));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = (name: string) => path.join(root, name);
  const cli = path.join(root, 'runtime', 'node_modules', '@playwright', 'mcp', 'cli.js'), data = file('data');
  const powershell = path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  for (const directory of [path.dirname(cli), data, path.dirname(powershell)]) await mkdir(directory, { recursive: true });
  await writeFile(cli, fakeMcp); await writeFile(file('bridge.mjs'), bridgeScript(file('runtime')));
  await writeFile(powershell, `#!/bin/sh\necho run >> '${file('runs')}'\nprintf '%s\\n' "$@" > '${file('arguments')}'\ncat '${file('commandline')}'\nexit "$(cat '${file('status')}')"\n`, { mode: 0o700 });
  await writeFile(file('preload.cjs'), `Object.defineProperty(process,'platform',{value:'win32'});
const {readFileSync}=require('node:fs'),started=Date.now();
Date.now=()=>started+Number(readFileSync(${JSON.stringify(file('clock'))},'utf8'));\n`);
  await writeFile(file('runs'), '');
  /** What PowerShell prints from now on, and its exit status. */
  const says = async (line: string, status = 0) => { await writeFile(file('commandline'), line); await writeFile(file('status'), String(status)); };
  /** The bridge's clock, in milliseconds since the bridge started. It only moves here. */
  const clock = (elapsed: number) => writeFile(file('clock'), String(elapsed));
  await clock(0);
  const runs = async () => (await readFile(file('runs'), 'utf8')).split('\n').filter(Boolean).length;
  const asked = async () => (await readFile(file('arguments'), 'utf8')).trimEnd().split('\n');
  const controls: string[] = [];
  const server = createServer(async (request: IncomingMessage, response) => {
    for await (const _ of request);
    controls.push(`${request.url} ${request.headers.authorization}`);
    response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"ok":true}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  /** A running process for session.json to name. */
  const standIn = async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1<<30)'], { stdio: 'ignore' });
    t.after(() => { child.kill('SIGKILL'); });
    await once(child, 'spawn');
    return child;
  };
  /** session.json as the plugin writes it: every browser it starts gets a new token and epoch. */
  const connect = (browserPid: number, session = { token: 'test-token', epoch: 1 }) => writeFile(path.join(data, 'session.json'), JSON.stringify({ version: 2, workspaceId: 'workspace', endpoint, cdpEndpoint: 'http://127.0.0.1:9', mcpCli: cli, artifactDir: path.join(data, 'artifacts'), workspaceDirectory: null, browserPid, ...session }));
  const start = () => {
    const child = spawn(process.execPath, ['--require', file('preload.cjs'), file('bridge.mjs'), path.join(data, 'session.json')], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, SystemRoot: root } });
    const stop = async () => { if (child.exitCode !== null || child.signalCode !== null) return; child.stdin.end(); const timer = setTimeout(() => child.kill('SIGKILL'), 5000); await once(child, 'exit'); clearTimeout(timer); };
    t.after(stop);
    let id = 0; const pending = new Map<number, (value: any) => void>();
    createInterface({ input: child.stdout }).on('line', line => { const message = JSON.parse(line); pending.get(message.id)?.(message); pending.delete(message.id); });
    const request = (method: string, params: unknown = {}) => new Promise<any>(resolve => { const next = ++id; pending.set(next, resolve); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: next, method, params }) + '\n'); });
    /** One control request to the plugin, which reads session.json first. True when it went through, false when refused as not running. */
    const control = async () => {
      const { result } = await request('tools/call', { name: 'browser_diagnostics', arguments: {} });
      if (result.isError) assert.match(result.content[0].text, NOT_RUNNING);
      return result.isError !== true;
    };
    return { request, control, stop };
  };
  return { profile: path.join(data, 'profile'), says, clock, runs, asked, controls, standIn, connect, start };
}

test('on Windows the bridge trusts session.json only for a Chromium of this user with this workspace\'s Profile', { skip, timeout: 60_000 }, async t => {
  const { profile, says, asked, standIn, connect, start } = await fixture(t);
  const chromium = await standIn(); await connect(chromium.pid!);
  const cases: [name: string, commandLine: string, trusted: boolean, status?: number][] = [
    ['the whole argument quoted', commandLine(`"--user-data-dir=${profile}"`, debugging), true],
    ['only the value quoted', commandLine(debugging, `--user-data-dir="${profile}"`), true],
    ['another Profile that starts the same', commandLine(`"--user-data-dir=${profile}-old"`, debugging), false],
    ['no remote debugging on 127.0.0.1', commandLine(`"--user-data-dir=${profile}"`), false],
    ['another program', notepad, false],
    ['a process of another user: nothing printed', '', false],
    ['PowerShell failed', commandLine(`"--user-data-dir=${profile}"`, debugging), false, 1],
  ];
  for (const [name, line, trusted, status] of cases) {
    await says(line, status);
    const bridge = start(), reply = await bridge.request('initialize', initialize);
    if (trusted) assert.equal(reply.error, undefined, name); else assert.match(reply.error?.message ?? '', NOT_RUNNING, name);
    // The plugin's check reads the same command line the same way.
    if (!status) assert.equal(isBrowserCommandLine(line, profile), trusted, name);
    await bridge.stop();
  }
  // And the bridge runs the plugin's script.
  assert.deepEqual(await asked(), ['-NoProfile', '-NonInteractive', '-Command', ownedCommandLineScript(chromium.pid!)]);
});

test('on Windows a full-width space in the user folder stays inside the Profile argument', { skip, timeout: 60_000 }, async t => {
  // Windows ends an argument at a space or a tab only, so Node leaves this argument unquoted.
  const { profile, says, standIn, connect, start } = await fixture(t, 'paseo-bridge-山田\u3000太郎-');
  const line = commandLine(`--user-data-dir=${profile}`, debugging);
  await says(line); await connect((await standIn()).pid!);
  assert.equal((await start().request('initialize', initialize)).error, undefined);
  assert.equal(isBrowserCommandLine(line, profile), true);
});

test('on Windows the bridge asks PowerShell once per browser process, again after processCheckMs, and never keeps a refusal', { skip, timeout: 60_000 }, async t => {
  const { profile, says, clock, runs, asked, controls, standIn, connect, start } = await fixture(t);
  const owned = commandLine(`"--user-data-dir=${profile}"`, debugging), ttl = BUDGETS.processCheckMs;
  const first = await standIn(), second = await standIn();
  const exited = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' }); await once(exited, 'exit');
  await says(owned); await connect(first.pid!);
  const bridge = start();
  assert.equal((await bridge.request('initialize', initialize)).error, undefined);
  assert.equal(await runs(), 1);
  // Every control request reads session.json again; PowerShell is not started again for the same process …
  for (let index = 0; index < 3; index++) assert.equal(await bridge.control(), true);
  assert.equal((await bridge.request('tools/list')).error, undefined);
  await clock(ttl - 1); assert.equal(await bridge.control(), true);
  assert.equal(await runs(), 1);
  assert.deepEqual(controls, Array(4).fill('/diagnostics Bearer test-token'));
  // … until processCheckMs has passed.
  await clock(ttl); assert.equal(await bridge.control(), true);
  assert.equal(await runs(), 2);
  // session.json names another process: asked at once.
  await connect(second.pid!); assert.equal(await bridge.control(), true);
  assert.equal(await runs(), 3); assert.equal((await asked())[3], ownedCommandLineScript(second.pid!));
  // A refusal is not kept: PowerShell is asked on every call, and the browser counts again as soon as it confirms.
  await clock(2 * ttl); await says(notepad);
  assert.equal(await bridge.control(), false); assert.equal(await bridge.control(), false);
  assert.equal(await runs(), 5);
  await says(owned); assert.equal(await bridge.control(), true); assert.equal(await bridge.control(), true);
  assert.equal(await runs(), 6);
  // A clock that was set back does not make the answer last longer.
  await clock(0); assert.equal(await bridge.control(), true);
  assert.equal(await runs(), 7);
  // A process that is gone is refused without PowerShell, and what was confirmed before no longer counts.
  await connect(exited.pid!); assert.equal(await bridge.control(), false);
  assert.equal(await runs(), 7);
  await connect(second.pid!); assert.equal(await bridge.control(), true);
  assert.equal(await runs(), 8);
});

test('on Windows a reused process id counts no longer than processCheckMs, and not at all once session.json describes another browser session', { skip, timeout: 60_000 }, async t => {
  const { profile, says, clock, runs, standIn, connect, start } = await fixture(t);
  const owned = commandLine(`"--user-data-dir=${profile}"`, debugging), ttl = BUDGETS.processCheckMs;
  const pid = (await standIn()).pid!;
  await says(owned); await connect(pid, { token: 'token-1', epoch: 1 });
  const bridge = start();
  assert.equal((await bridge.request('initialize', initialize)).error, undefined);
  // The Chromium ends and its process id goes to another program. Until the answer runs out the bridge does not ask …
  await says(notepad);
  await clock(ttl - 1); assert.equal(await bridge.control(), true);
  assert.equal(await runs(), 1);
  // … and then it refuses.
  await clock(ttl); assert.equal(await bridge.control(), false);
  assert.equal(await runs(), 2);
  // A session.json with the same process id and another token or epoch is another browser session: asked right away.
  for (const [step, session] of [{ token: 'token-2', epoch: 1 }, { token: 'token-2', epoch: 2 }].entries()) {
    await says(owned); assert.equal(await bridge.control(), true);
    await says(notepad); await connect(pid, session);
    assert.equal(await bridge.control(), false, JSON.stringify(session));
    assert.equal(await runs(), 4 + 2 * step);
  }
});
