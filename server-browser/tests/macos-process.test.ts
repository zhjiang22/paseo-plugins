import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { BrowserManager } from '../server/browser-manager';
import { PS, isBrowserProcess, processStatus, psArguments, readProcessStatus } from '../server/macos-process';
import { stubProperty } from './stub-property';

const uid = process.getuid?.() ?? 501;
const profile = '/Users/kyle/.local/share/paseo-server-browser/visual/ws-1/profile';
const shell = '/Users/kyle/Library/Caches/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-mac-arm64/chrome-headless-shell';
const debugging = '--remote-debugging-address=127.0.0.1';
const title = (...extra: string[]) => [shell, '--headless', '--no-sandbox', ...extra, '--window-size=1120,720', 'about:blank'].join(' ');
/** What `ps -ww -o uid=,args= -p <pid>` prints: the user id right-aligned, a space, the arguments joined by spaces. */
const listed = (command: string, owner = uid) => `${String(owner).padStart(5)} ${command}\n`;

test('ps is asked for one process, its user id and its whole argument list, without a shell', () => {
  assert.equal(PS, '/bin/ps');
  assert.deepEqual(psArguments(4242), ['-ww', '-o', 'uid=,args=', '-p', '4242']);
});

test('a ps line reads as the user id and the arguments; anything else reads as nothing', () => {
  assert.deepEqual(readProcessStatus('  501 /bin/zsh -l\n'), { uid: 501, command: '/bin/zsh -l' });
  assert.deepEqual(readProcessStatus(' 1001 /usr/bin/node -e setInterval(()=>{},1<<30)'), { uid: 1001, command: '/usr/bin/node -e setInterval(()=>{},1<<30)' });
  assert.deepEqual(readProcessStatus('    0 /sbin/launchd\n'), { uid: 0, command: '/sbin/launchd' });
  // No process: ps prints nothing. A header, a second line or no user id is not one ps line.
  for (const output of ['', '\n', '  UID ARGS\n  501 /bin/zsh\n', '  501 /bin/zsh\n  502 /bin/zsh\n', 'root /sbin/launchd\n', '501\n'])
    assert.equal(readProcessStatus(output), null, JSON.stringify(output));
});

test('on macOS only the exact Profile argument, with remote debugging on 127.0.0.1, in a process of this user identifies the plugin\'s Chromium', () => {
  assert.equal(isBrowserProcess(listed(title(`--user-data-dir=${profile}`, debugging)), profile), true);
  assert.equal(isBrowserProcess(listed(title(debugging, `--user-data-dir=${profile}`)), profile), true);
  // ps joins arguments with spaces, so a Profile path with a space is still found whole.
  const spaced = '/Users/kyle/Browser Data/ws-1/profile';
  assert.equal(isBrowserProcess(listed(title(`--user-data-dir=${spaced}`, debugging)), spaced), true);
  // Another Profile whose path only starts with, or continues, this workspace's.
  assert.equal(isBrowserProcess(listed(title(`--user-data-dir=${profile}-old`, debugging)), profile), false);
  assert.equal(isBrowserProcess(listed(title(`--user-data-dir=${profile}/Default`, debugging)), profile), false);
  assert.equal(isBrowserProcess(listed(title(`--user-data-dir=${profile.slice(0, -1)}`, debugging)), profile), false);
  assert.equal(isBrowserProcess(listed(title(`--user-data-dir=x${profile}`, debugging)), profile), false);
  // The Profile is right, remote debugging is missing or not on 127.0.0.1.
  assert.equal(isBrowserProcess(listed(title(`--user-data-dir=${profile}`)), profile), false);
  assert.equal(isBrowserProcess(listed(title(`--user-data-dir=${profile}`, '--remote-debugging-address=127.0.0.10')), profile), false);
  assert.equal(isBrowserProcess(listed(title(debugging)), profile), false);
  // Another program, or the right arguments in a process of another user.
  assert.equal(isBrowserProcess(listed('/System/Applications/TextEdit.app/Contents/MacOS/TextEdit notes.txt'), profile), false);
  assert.equal(isBrowserProcess(listed(title(`--user-data-dir=${profile}`, debugging), uid + 1), profile), false);
  assert.equal(isBrowserProcess(listed(title(`--user-data-dir=${profile}`, debugging), 7), profile, 7), true, 'the user id compared is the one given');
  // The process is gone: ps prints nothing.
  assert.equal(isBrowserProcess('', profile), false);
});

// The macOS branch of the plugin's check, run here: process.platform says darwin and ps is a stand-in that answers from a
// table by process id; with 'real' the plugin's own runner asks the real /bin/ps. Either way the process ids asked about are
// noted. The processes are real ones of this test, so signals reach them as they would on macOS.
async function macosHost(t: TestContext, ps?: 'real') {
  const dataRoot = await mkdtemp(path.join(tmpdir(), 'sb macos '));
  const answers = new Map<number, string | Error>(), asked: number[] = [];
  const manager = new BrowserManager({
    dataRoot,
    ps: async (pid: number) => {
      asked.push(pid);
      if (ps === 'real') return processStatus(pid);
      const answer = answers.get(pid);
      if (typeof answer !== 'string') throw answer ?? new Error(`unexpected process ${pid}`);
      return answer;
    },
  });
  t.after(async () => { await manager.close(); await rm(dataRoot, { recursive: true, force: true }); });
  const profileOf = (id: string) => path.join(dataRoot, id, 'profile');
  const owned = (id: string) => listed(title(`--user-data-dir=${profileOf(id)}`, debugging));
  /** A running process with these arguments, and what the stand-in ps says about it. */
  const running = async (answer: string | Error, args: string[] = []) => {
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1<<30)', '--', ...args], { stdio: 'ignore' });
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

test('on macOS, restoration keeps the session.json of a leftover Chromium that ps confirms and removes every other', { timeout: 30_000 }, async t => {
  const { manager, asked, owned, profileOf, running, leftover } = await macosHost(t);
  const exited = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' }); await once(exited, 'exit');
  const cases = {
    'still-running': await running(owned('still-running')),
    // The recorded process id now belongs to another program, to a Chromium with another Profile, or to another user.
    'reused': await running(listed('/System/Applications/TextEdit.app/Contents/MacOS/TextEdit notes.txt')),
    'other-profile': await running(listed(title(`--user-data-dir=${profileOf('other-profile')}-old`, debugging))),
    'no-debugging': await running(listed(title(`--user-data-dir=${profileOf('no-debugging')}`))),
    'other-user': await running(listed(title(`--user-data-dir=${profileOf('other-user')}`, debugging), uid + 1)),
    // ps printed nothing, or failed.
    'unlisted': await running(''),
    'unanswered': await running(new Error('ps exited with status 1')),
  };
  for (const [id, child] of Object.entries(cases)) await leftover(id, child.pid!);
  await leftover('crashed', exited.pid!);
  stubProperty(t, process, 'platform', 'darwin');
  await manager.restore([...Object.keys(cases), 'crashed']);
  await access(manager.metadataPath('still-running'));
  for (const id of ['reused', 'other-profile', 'no-debugging', 'other-user', 'unlisted', 'unanswered', 'crashed']) await assert.rejects(access(manager.metadataPath(id)), id);
  // ps is asked once per process that is still there; not for the one that is gone.
  assert.deepEqual([...asked].sort(), Object.values(cases).map(child => child.pid!).sort());
});

test('on macOS, a leftover Chromium is stopped before its Profile is deleted, and a reused process id is left alone', { timeout: 30_000 }, async t => {
  const { manager, dataRoot, owned, running, leftover } = await macosHost(t);
  const chromium = await running(owned('archived')), stranger = await running(listed('/System/Applications/TextEdit.app/Contents/MacOS/TextEdit notes.txt'));
  await leftover('archived', chromium.pid!); await leftover('recycled', stranger.pid!);
  stubProperty(t, process, 'platform', 'darwin');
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

// The real /bin/ps (procps here, as on the CI runners) with process.platform saying darwin, next to the Linux /proc check
// on the same processes. procps prints `uid=,args=` the way macOS ps does. ps joins arguments with spaces, so the macOS
// check accepts exactly what the Linux check's space-joined reading accepts, and no more.
test('on macOS the real ps gives the same answers as the Linux /proc check, also for an argument with spaces', { skip: process.platform !== 'linux' || !existsSync('/bin/ps'), timeout: 30_000 }, async t => {
  const { manager, asked, profileOf, running, leftover } = await macosHost(t, 'real');
  const cases: [id: string, args: (profile: string) => string[], owned: boolean][] = [
    ['exact', p => [`--user-data-dir=${p}`, debugging], true],
    ['debugging-first', p => [debugging, `--user-data-dir=${p}`], true],
    ['other-profile', p => [`--user-data-dir=${p}-old`, debugging], false],
    ['inside-profile', p => [`--user-data-dir=${p}/Default`, debugging], false],
    ['no-debugging', p => [`--user-data-dir=${p}`], false],
    ['other-address', p => [`--user-data-dir=${p}`, '--remote-debugging-address=127.0.0.10'], false],
    ['no-arguments', () => [], false],
    // Both texts inside one argument: the Linux check's space-joined reading (for Chromium's rewritten process title)
    // accepts it, and so does ps's space-joined output. Only a process of the daemon's own user can look like this.
    ['one-spaced-argument', p => [`notes --user-data-dir=${p} ${debugging} .txt`], true],
  ];
  const pids = new Map<string, number>();
  for (const [id, args] of cases) { const child = await running('', args(profileOf(id))); pids.set(id, child.pid!); await leftover(id, child.pid!); }
  const answers = async () => new Map((await manager.listOrphans([])).map(item => [item.workspaceId, item.pid]));
  const linux = await answers();
  assert.deepEqual(asked, [], 'Linux reads /proc');
  stubProperty(t, process, 'platform', 'darwin');
  const macos = await answers();
  assert.deepEqual([...asked].sort(), [...pids.values()].sort(), 'macOS asks ps about every process');
  for (const [id, , owned] of cases) {
    assert.equal(linux.get(id), owned ? pids.get(id) : null, `linux: ${id}`);
    assert.equal(macos.get(id), linux.get(id), `macos: ${id}`);
  }
  // A process of another user: ps prints its user id, which is not this one.
  stubProperty(t, process, 'getuid', () => uid + 1);
  assert.equal((await answers()).get('exact'), null);
});
