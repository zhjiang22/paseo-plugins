import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { BrowserManager } from '../server/browser-manager';
import { isBrowserCommandLine, ownedCommandLineScript, windowsArguments } from '../server/windows-process';
import { stubProperty } from './stub-property';

// A Windows user folder with a space in it: Node then quotes the whole --user-data-dir argument when it starts Chromium.
const profile = 'C:\\Users\\Kyle Smith\\.local\\share\\paseo-server-browser\\visual\\ws-1\\profile';
const shell = 'C:\\Users\\Kyle Smith\\AppData\\Local\\ms-playwright\\chromium_headless_shell-1200\\chrome-headless-shell-win64\\chrome-headless-shell.exe';
const debugging = '--remote-debugging-address=127.0.0.1';
const commandLine = (...extra: string[]) => [`"${shell}"`, '--headless', '--no-sandbox', ...extra, '--window-size=1120,720', 'about:blank'].join(' ');

test('a Windows command line is read as whole arguments', () => {
  assert.deepEqual(windowsArguments(commandLine(`"--user-data-dir=${profile}"`, debugging)),
    [shell, '--headless', '--no-sandbox', `--user-data-dir=${profile}`, debugging, '--window-size=1120,720', 'about:blank']);
  // Only the value quoted, tabs between arguments and a line end after the last one.
  assert.deepEqual(windowsArguments(`chrome.exe\t--user-data-dir="${profile}"\t${debugging}\r\n`), ['chrome.exe', `--user-data-dir=${profile}`, debugging]);
  // Windows ends an argument at a space or a tab only: a full-width space in a user folder stays inside its argument.
  assert.deepEqual(windowsArguments('chrome.exe --user-data-dir=C:\\Users\\山田\u3000太郎\\profile'), ['chrome.exe', '--user-data-dir=C:\\Users\\山田\u3000太郎\\profile']);
  assert.deepEqual(windowsArguments(''), []);
});

test('on Windows only the exact Profile argument, with remote debugging on 127.0.0.1, identifies the plugin\'s Chromium', () => {
  assert.equal(isBrowserCommandLine(commandLine(`"--user-data-dir=${profile}"`, debugging), profile), true);
  assert.equal(isBrowserCommandLine(commandLine(debugging, `--user-data-dir="${profile}"`), profile), true);
  assert.equal(isBrowserCommandLine(commandLine('--user-data-dir=C:\\data\\ws-1\\profile', debugging), 'C:\\data\\ws-1\\profile'), true, 'a path without spaces is not quoted');
  // Another Profile whose path only starts with, or continues, this workspace's.
  assert.equal(isBrowserCommandLine(commandLine(`"--user-data-dir=${profile}-old"`, debugging), profile), false);
  assert.equal(isBrowserCommandLine(commandLine(`"--user-data-dir=${profile}\\Default"`, debugging), profile), false);
  assert.equal(isBrowserCommandLine(commandLine(`"--user-data-dir=${profile.slice(0, -1)}"`, debugging), profile), false);
  // The Profile is right, remote debugging is missing or not on 127.0.0.1.
  assert.equal(isBrowserCommandLine(commandLine(`"--user-data-dir=${profile}"`), profile), false);
  assert.equal(isBrowserCommandLine(commandLine(`"--user-data-dir=${profile}"`, '--remote-debugging-address=127.0.0.10'), profile), false);
  assert.equal(isBrowserCommandLine(commandLine(debugging), profile), false);
  // Both texts inside one other argument are not two arguments.
  assert.equal(isBrowserCommandLine(`notepad.exe "notes --user-data-dir=${profile} ${debugging} .txt"`, profile), false);
  // A process of another user: the script prints nothing.
  assert.equal(isBrowserCommandLine('', profile), false);
});

// The Windows branch of the plugin's check, run here: process.platform says win32 and PowerShell is a stand-in that answers
// from a table by process id. The processes are real ones of this test, so signals reach them as they would on Windows.
async function windowsHost(t: TestContext) {
  const dataRoot = await mkdtemp(path.join(tmpdir(), 'sb windows '));
  const answers = new Map<number, string | Error>(), asked: string[] = [];
  const manager = new BrowserManager({
    dataRoot,
    powershell: async script => {
      asked.push(script);
      const answer = answers.get(Number(/ProcessId=(\d+)/.exec(script)?.[1]));
      if (typeof answer !== 'string') throw answer ?? new Error(`unexpected script: ${script}`);
      return answer;
    },
  });
  t.after(async () => { await manager.close(); await rm(dataRoot, { recursive: true, force: true }); });
  const profileOf = (id: string) => path.join(dataRoot, id, 'profile');
  const owned = (id: string) => commandLine(`"--user-data-dir=${profileOf(id)}"`, debugging);
  /** A running process and what PowerShell says about it. */
  const running = async (answer: string | Error) => {
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1<<30)'], { stdio: 'ignore' });
    t.after(() => { child.kill('SIGKILL'); });
    await once(child, 'spawn'); answers.set(child.pid!, answer);
    return child;
  };
  const leftover = async (id: string, browserPid: number) => {
    await mkdir(profileOf(id), { recursive: true, mode: 0o700 });
    await writeFile(path.join(dataRoot, id, 'state.json'), JSON.stringify({ version: 2, desiredRunning: false }), { mode: 0o600 });
    await writeFile(manager.metadataPath(id), JSON.stringify({ version: 2, workspaceId: id, endpoint: 'http://127.0.0.1:9', token: '0'.repeat(64), cdpEndpoint: 'http://127.0.0.1:9', browserPid, epoch: 1 }), { mode: 0o600 });
  };
  return { manager, dataRoot, asked, owned, profileOf, running, leftover };
}

test('on Windows, restoration keeps the session.json of a leftover Chromium that PowerShell confirms and removes every other', { timeout: 30_000 }, async t => {
  const { manager, asked, owned, profileOf, running, leftover } = await windowsHost(t);
  const exited = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' }); await once(exited, 'exit');
  const cases = {
    'still-running': await running(owned('still-running')),
    // The recorded process id now belongs to another program, to a Chromium with another Profile, or to another user.
    'reused': await running('"C:\\Windows\\System32\\notepad.exe" notes.txt'),
    'other-profile': await running(commandLine(`"--user-data-dir=${profileOf('other-profile')}-old"`, debugging)),
    'no-debugging': await running(commandLine(`"--user-data-dir=${profileOf('no-debugging')}"`)),
    'other-user': await running(''),
    // PowerShell did not answer in time, or could not be started.
    'unanswered': await running(new Error('powershell.exe timed out')),
  };
  for (const [id, child] of Object.entries(cases)) await leftover(id, child.pid!);
  await leftover('crashed', exited.pid!);
  stubProperty(t, process, 'platform', 'win32');
  await manager.restore([...Object.keys(cases), 'crashed']);
  await access(manager.metadataPath('still-running'));
  for (const id of ['reused', 'other-profile', 'no-debugging', 'other-user', 'unanswered', 'crashed']) await assert.rejects(access(manager.metadataPath(id)), id);
  // The same script the bridge runs, once per process that is still there; none for the one that is gone.
  assert.deepEqual([...asked].sort(), Object.values(cases).map(child => ownedCommandLineScript(child.pid!)).sort());
});

test('on Windows, a leftover Chromium is stopped before its Profile is deleted, and a reused process id is left alone', { timeout: 30_000 }, async t => {
  const { manager, dataRoot, owned, running, leftover } = await windowsHost(t);
  const chromium = await running(owned('archived')), stranger = await running('"C:\\Windows\\System32\\notepad.exe" notes.txt');
  await leftover('archived', chromium.pid!); await leftover('recycled', stranger.pid!);
  stubProperty(t, process, 'platform', 'win32');
  const orphans = await manager.listOrphans([]);
  assert.deepEqual(orphans.map(item => [item.workspaceId, item.kind, item.pid]).sort(), [['archived', 'process', chromium.pid], ['recycled', 'profile', null]]);
  const stopped = once(chromium, 'exit');
  await manager.deleteOrphan('archived', []);
  await stopped;
  await assert.rejects(access(path.join(dataRoot, 'archived')), 'deleted once its Chromium was gone');
  await manager.deleteOrphan('recycled', []);
  await assert.rejects(access(path.join(dataRoot, 'recycled')));
  assert.equal(stranger.exitCode ?? stranger.signalCode, null, 'a process that is not the plugin\'s Chromium is never signalled');
  process.kill(stranger.pid!, 0);
});
