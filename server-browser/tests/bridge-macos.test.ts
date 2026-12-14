import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { bridgeScript, bridgeSource } from '../server/bridge-source';
import { BUDGETS } from '../server/budgets';
import { PROCESS_STATUS_LINE, PS, isBrowserProcess, psArguments } from '../server/macos-process';

// The bridge on macOS, run on this host. A preload makes the bridge process alone say it is on macOS and gives it a clock
// that stands still until the test moves it. It also notes every program the bridge runs. With a stand-in, it sends the
// bridge's /bin/ps run to a script that notes each run and its arguments, then prints the line the test chose; without one
// the bridge runs the real /bin/ps (procps here, as on the CI runners; it prints `uid=,args=` as macOS ps does). Linux has
// /proc, which the bridge must not read on macOS, so the tests check that ps did run. The preload can also say the bridge
// runs in Electron, as in the Paseo desktop app. On real Windows the stand-ins cannot run.
const skip = process.platform === 'win32';
const noRealPs = skip || !existsSync('/bin/ps');
const fakeMcp = `import {writeFileSync} from 'node:fs';
import {createInterface} from 'node:readline';
writeFileSync(new URL('environment.json',import.meta.url),JSON.stringify(process.env));
createInterface({input:process.stdin}).on('line',line=>{const message=JSON.parse(line);if(message.id===undefined)return;
process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:message.id,result:message.method==='initialize'?{protocolVersion:'2025-03-26',capabilities:{},serverInfo:{name:'fake',version:'1'}}:{}})+'\\n');});`;
const initialize = { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } };
const debugging = '--remote-debugging-address=127.0.0.1';
const uid = process.getuid?.() ?? 501;
const shell = '/Users/kyle/Library/Caches/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell';
const listed = (owner: number, ...args: string[]) => `${String(owner).padStart(5)} ${args.join(' ')}\n`;
const title = (...extra: string[]) => listed(uid, shell, '--headless', ...extra, 'about:blank');
const textEdit = listed(uid, '/System/Applications/TextEdit.app/Contents/MacOS/TextEdit', 'notes.txt');
const NOT_RUNNING = /服务器浏览器尚未启动或正在恢复/;

/** platform 'host' leaves process.platform alone; ps 'real' leaves /bin/ps alone. */
type Options = { platform?: 'darwin' | 'host'; electron?: boolean; ps?: 'stand-in' | 'real'; getuid?: number };

// The default folder has a space in its path, as a Profile under a folder named with one would.
async function fixture(t: TestContext, { platform = 'darwin', electron = false, ps = 'stand-in', getuid }: Options = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'paseo bridge macos '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = (name: string) => path.join(root, name);
  const cli = path.join(root, 'runtime', 'node_modules', '@playwright', 'mcp', 'cli.js'), data = file('data');
  for (const directory of [path.dirname(cli), data]) await mkdir(directory, { recursive: true });
  await writeFile(cli, fakeMcp); await writeFile(file('bridge.mjs'), bridgeScript(file('runtime')));
  await writeFile(file('ps'), `#!/bin/sh\necho run >> '${file('runs')}'\nprintf '%s\\n' "$@" > '${file('arguments')}'\ncat '${file('listed')}'\nexit "$(cat '${file('status')}')"\n`, { mode: 0o700 });
  const preload = [
    platform === 'darwin' ? `Object.defineProperty(process,'platform',{value:'darwin'});` : '',
    electron ? `Object.defineProperty(process,'versions',{value:{...process.versions,electron:'42.0.0'}});` : '',
    getuid === undefined ? '' : `process.getuid=()=>${getuid};`,
    `const {readFileSync}=require('node:fs'),started=Date.now();
Date.now=()=>started+Number(readFileSync(${JSON.stringify(file('clock'))},'utf8'));`,
    `const childProcess=require('node:child_process'),{promisify}=require('node:util'),{syncBuiltinESMExports}=require('node:module'),{appendFileSync}=require('node:fs');
const execFile=childProcess.execFile,standIn=${JSON.stringify(ps === 'stand-in' ? file('ps') : null)};
const swap=(file,args)=>{appendFileSync(${JSON.stringify(file('programs'))},JSON.stringify([file,...args])+'\\n');return standIn&&file==='/bin/ps'?standIn:file;};
childProcess.execFile=Object.assign(function(file,args,...rest){return execFile.call(this,swap(file,args),args,...rest);},{[promisify.custom]:(file,args,...rest)=>execFile[promisify.custom](swap(file,args),args,...rest)});
syncBuiltinESMExports();`,
  ];
  await writeFile(file('preload.cjs'), preload.filter(Boolean).join('\n') + '\n');
  await writeFile(file('runs'), ''); await writeFile(file('programs'), '');
  /** What the stand-in ps prints from now on, and its exit status. */
  const says = async (output: string, status = 0) => { await writeFile(file('listed'), output); await writeFile(file('status'), String(status)); };
  await says('', 1);
  /** The bridge's clock, in milliseconds since the bridge started. It only moves here. */
  const clock = (elapsed: number) => writeFile(file('clock'), String(elapsed));
  await clock(0);
  const runs = async () => (await readFile(file('runs'), 'utf8')).split('\n').filter(Boolean).length;
  const asked = async () => (await readFile(file('arguments'), 'utf8')).trimEnd().split('\n');
  /** Every program the bridge ran, with its arguments, as the bridge named it. */
  const programs = async () => (await readFile(file('programs'), 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]);
  /** The environment Playwright MCP was started with; rejects when it was never started. */
  const mcpEnvironment = async () => JSON.parse(await readFile(path.join(path.dirname(cli), 'environment.json'), 'utf8')) as Record<string, string>;
  const controls: string[] = [];
  const server = createServer(async (request: IncomingMessage, response) => {
    for await (const _ of request);
    controls.push(`${request.url} ${request.headers.authorization}`);
    response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"ok":true}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  /** A running process for session.json to name, with these arguments. */
  const standIn = async (...args: string[]) => {
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1<<30)', '--', ...args], { stdio: 'ignore' });
    t.after(() => { child.kill('SIGKILL'); });
    await once(child, 'spawn');
    return child;
  };
  /** session.json as the plugin writes it: every browser it starts gets a new token and epoch. */
  const connect = (browserPid: number, session = { token: 'test-token', epoch: 1 }) => writeFile(path.join(data, 'session.json'), JSON.stringify({ version: 2, workspaceId: 'workspace', endpoint, cdpEndpoint: 'http://127.0.0.1:9', mcpCli: cli, artifactDir: path.join(data, 'artifacts'), workspaceDirectory: null, browserPid, ...session }));
  const start = (env: Record<string, string> = {}) => {
    const child = spawn(process.execPath, ['--require', file('preload.cjs'), file('bridge.mjs'), path.join(data, 'session.json')], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } });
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
  return { profile: path.join(data, 'profile'), says, clock, runs, asked, programs, controls, mcpEnvironment, standIn, connect, start };
}

test('the bridge reads a ps line with the plugin\'s own pattern', () => {
  // bridgeSource is a String.raw template, so its backslashes reach the bridge file as written. The runs below check the
  // arguments ps gets and what the bridge makes of its output.
  assert.ok(bridgeSource.includes(`execFile)('${PS}',['-ww','-o','uid=,args=','-p',String(pid)],{timeout:5000})`), 'the same command');
  assert.ok(bridgeSource.includes(`=${PROCESS_STATUS_LINE}.exec(stdout.replace(/\\n$/,''))`), 'the same line pattern');
});

test('on macOS the bridge trusts session.json only for a Chromium of this user with this workspace\'s Profile', { skip, timeout: 60_000 }, async t => {
  const { profile, says, asked, programs, standIn, connect, start, mcpEnvironment } = await fixture(t);
  const chromium = await standIn(); await connect(chromium.pid!);
  const cases: [name: string, output: string, trusted: boolean, status?: number][] = [
    ['the Profile and remote debugging', title(`--user-data-dir=${profile}`, debugging), true],
    ['in the other order', title(debugging, `--user-data-dir=${profile}`), true],
    ['another Profile that starts the same', title(`--user-data-dir=${profile}-old`, debugging), false],
    ['a folder inside the Profile', title(`--user-data-dir=${profile}/Default`, debugging), false],
    ['no remote debugging on 127.0.0.1', title(`--user-data-dir=${profile}`, '--remote-debugging-address=127.0.0.10'), false],
    ['another program', textEdit, false],
    ['a process of another user', listed(uid + 1, shell, `--user-data-dir=${profile}`, debugging), false],
    ['ps printed nothing', '', false, 1],
    ['ps failed', title(`--user-data-dir=${profile}`, debugging), false, 1],
    ['two lines', title(`--user-data-dir=${profile}`, debugging) + textEdit, false],
  ];
  for (const [name, output, trusted, status] of cases) {
    await says(output, status);
    const bridge = start(), reply = await bridge.request('initialize', initialize);
    if (trusted) assert.equal(reply.error, undefined, name); else assert.match(reply.error?.message ?? '', NOT_RUNNING, name);
    // The plugin's check reads the same output the same way.
    if (!status) assert.equal(isBrowserProcess(output, profile), trusted, name);
    await bridge.stop();
  }
  // And the bridge runs /bin/ps with the plugin's arguments, nothing else.
  assert.deepEqual(await asked(), psArguments(chromium.pid!));
  assert.deepEqual(new Set((await programs()).map(program => JSON.stringify(program))), new Set([JSON.stringify([PS, ...psArguments(chromium.pid!)])]));
  // Plain Node: Playwright MCP gets no ELECTRON_RUN_AS_NODE.
  assert.equal((await mcpEnvironment()).ELECTRON_RUN_AS_NODE, undefined);
});

test('on macOS the bridge asks ps once per browser session within processCheckMs, and never keeps a refusal', { skip, timeout: 60_000 }, async t => {
  const { profile, says, clock, runs, asked, controls, standIn, connect, start } = await fixture(t);
  const owned = title(`--user-data-dir=${profile}`, debugging), ttl = BUDGETS.processCheckMs;
  const first = await standIn(), second = await standIn();
  const exited = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' }); await once(exited, 'exit');
  await says(owned); await connect(first.pid!);
  const bridge = start();
  assert.equal((await bridge.request('initialize', initialize)).error, undefined);
  assert.equal(await runs(), 1);
  // Every control request reads session.json again; ps is not run again for the same browser session …
  for (let index = 0; index < 3; index++) assert.equal(await bridge.control(), true);
  await clock(ttl - 1); assert.equal(await bridge.control(), true);
  assert.equal(await runs(), 1);
  assert.deepEqual(controls, Array(4).fill('/diagnostics Bearer test-token'));
  // … until processCheckMs has passed.
  await clock(ttl); assert.equal(await bridge.control(), true);
  assert.equal(await runs(), 2);
  // session.json names another process, or the same process id with another token: asked at once.
  await connect(second.pid!); assert.equal(await bridge.control(), true);
  assert.equal(await runs(), 3); assert.deepEqual(await asked(), psArguments(second.pid!));
  await says(textEdit); await connect(second.pid!, { token: 'token-2', epoch: 2 });
  assert.equal(await bridge.control(), false);
  assert.equal(await runs(), 4);
  // A refusal is not kept: ps is run on every call, and the browser counts again as soon as it confirms.
  assert.equal(await bridge.control(), false);
  assert.equal(await runs(), 5);
  await says(owned); assert.equal(await bridge.control(), true); assert.equal(await bridge.control(), true);
  assert.equal(await runs(), 6);
  // A process that is gone is refused without ps, and what was confirmed before no longer counts.
  await connect(exited.pid!); assert.equal(await bridge.control(), false);
  assert.equal(await runs(), 6);
  await connect(second.pid!, { token: 'token-2', epoch: 2 }); assert.equal(await bridge.control(), true);
  assert.equal(await runs(), 7);
});

// The Paseo desktop app on macOS: the bridge runs in Electron (in Node mode) and Chromium is a real process. The real ps
// answers for it, and Playwright MCP, started with the same Electron binary, must get ELECTRON_RUN_AS_NODE as well.
test('in the macOS desktop app the bridge finds the browser with the real ps and starts Playwright MCP in Node mode', { skip: noRealPs, timeout: 60_000 }, async t => {
  const { profile, runs, programs, mcpEnvironment, standIn, connect, start } = await fixture(t, { electron: true, ps: 'real' });
  const chromium = await standIn(`--user-data-dir=${profile}`, debugging); await connect(chromium.pid!);
  assert.equal((await start().request('initialize', initialize)).error, undefined);
  assert.equal(await runs(), 0, 'the stand-in was not used');
  assert.deepEqual(await programs(), [[PS, ...psArguments(chromium.pid!)]]);
  const environment = await mcpEnvironment();
  assert.equal(environment.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(environment.PLAYWRIGHT_MCP_CDP_ENDPOINT, 'http://127.0.0.1:9');
  // A Chromium without this workspace's Profile is refused.
  await connect((await standIn(`--user-data-dir=${profile}-old`, debugging)).pid!);
  assert.match((await start().request('initialize', initialize)).error?.message ?? '', NOT_RUNNING);
});

test('on macOS the real ps refuses a browser whose user id is not this process\'s', { skip: noRealPs, timeout: 60_000 }, async t => {
  const { profile, programs, mcpEnvironment, standIn, connect, start } = await fixture(t, { ps: 'real', getuid: uid + 1 });
  const chromium = await standIn(`--user-data-dir=${profile}`, debugging); await connect(chromium.pid!);
  assert.match((await start().request('initialize', initialize)).error?.message ?? '', NOT_RUNNING);
  assert.deepEqual((await programs()).at(-1), [PS, ...psArguments(chromium.pid!)]);
  await assert.rejects(mcpEnvironment(), 'Playwright MCP was never started');
});

// ELECTRON_RUN_AS_NODE follows Electron, not the platform: a Linux desktop app gets it too, and a daemon on plain Node
// does not pass it on even when its own environment has it. The host's own process check (here /proc) finds the browser.
test('Playwright MCP gets ELECTRON_RUN_AS_NODE whenever the bridge runs in Electron, and only then', { skip, timeout: 60_000 }, async t => {
  for (const electron of [true, false]) {
    const { profile, mcpEnvironment, standIn, connect, start } = await fixture(t, { platform: 'host', electron, ps: 'real' });
    await connect((await standIn(`--user-data-dir=${profile}`, debugging)).pid!);
    const bridge = start({ ELECTRON_RUN_AS_NODE: '1' });
    assert.equal((await bridge.request('initialize', initialize)).error, undefined, `electron: ${electron}`);
    assert.equal((await mcpEnvironment()).ELECTRON_RUN_AS_NODE, electron ? '1' : undefined, `electron: ${electron}`);
    await bridge.stop();
  }
});
