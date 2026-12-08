import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { BrowserManager } from '../server/browser-manager';
import { headlessShellExecutable } from '../server/runtime';

// The Windows branches of the Chromium lookup (the plugin's and scripts/setup-runtime.mjs's) and of the runtime install, run
// on this host: process.platform says win32, here for the plugin and through a preload for the script. Home, LocalAppData,
// PLAYWRIGHT_BROWSERS_PATH and the runtime are temporary folders, and the runtime's packages are stand-ins. On real
// Windows the home folder does not follow HOME and the stand-in cmd.exe cannot run; runtime.test.ts has a test for there.
const skip = process.platform === 'win32';
const LOOKUP_VARIABLES = ['HOME', 'LOCALAPPDATA', 'PLAYWRIGHT_BROWSERS_PATH', 'PASEO_SERVER_BROWSER_EXECUTABLE'] as const;
type Lookup = { LOCALAPPDATA?: string; PLAYWRIGHT_BROWSERS_PATH?: string };

async function host(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'sb windows setup '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = (name: string) => path.join(root, name);
  const home = folder('home'), localAppData = folder('LocalAppData'), runtime = folder('runtime'), win32 = folder('win32.cjs');
  await writeFile(win32, "Object.defineProperty(process,'platform',{value:'win32'});\n");
  // The Chromium that the runtime's own Playwright would name: the last place both lookups try.
  const own = folder('own-chromium'); await writeFile(own, '');
  const { dependencies } = JSON.parse(await readFile(path.join('runtime-deps', 'package.json'), 'utf8'));
  await mkdir(runtime, { mode: 0o700 });
  for (const name of [...Object.keys(dependencies), 'playwright']) {
    const directory = path.join(runtime, 'node_modules', name);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'index.js'), `exports.chromium = { executablePath: () => ${JSON.stringify(own)} };`);
  }
  /** An empty headless shell of this build in a Playwright cache folder, laid out as on that platform. */
  const shell = async (cache: string, build: number, platform: NodeJS.Platform) => {
    const file = path.join(cache, `chromium_headless_shell-${build}`, headlessShellExecutable(platform)!);
    await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, '');
    return file;
  };
  /** The Chromium that `setup-runtime.mjs --check` and the plugin find on that platform with these variables: the same one. */
  const lookup = async (platform: NodeJS.Platform, variables: Lookup) => {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, PASEO_SERVER_BROWSER_RUNTIME: runtime, ...variables };
    for (const name of LOOKUP_VARIABLES) if (name !== 'HOME' && !(name in variables)) delete env[name];
    const check = spawnSync(process.execPath, [...(platform === 'win32' ? ['--require', win32] : []), 'scripts/setup-runtime.mjs', '--check'], { encoding: 'utf8', env });
    assert.equal(check.status, 0, check.stderr + check.stdout);
    const script = /^Chromium: (.*)$/m.exec(check.stdout)?.[1];
    // The plugin reads the same variables and platform in this process; both are put back afterwards.
    const previous = LOOKUP_VARIABLES.map(name => [name, process.env[name]] as const), real = Object.getOwnPropertyDescriptor(process, 'platform')!;
    for (const name of LOOKUP_VARIABLES) if (env[name] === undefined) delete process.env[name]; else process.env[name] = env[name];
    const manager = new BrowserManager({ dataRoot: folder('data'), runtimeRoot: runtime });
    try {
      Object.defineProperty(process, 'platform', { ...real, value: platform });
      const plugin = await (manager as unknown as { executable(): Promise<string> }).executable();
      assert.equal(script, plugin, 'setup-runtime.mjs and the plugin find the same Chromium');
      return plugin;
    } finally {
      Object.defineProperty(process, 'platform', real);
      for (const [name, value] of previous) if (value === undefined) delete process.env[name]; else process.env[name] = value;
      await manager.close();
    }
  };
  return { folder, home, localAppData, runtime, win32, own, shell, lookup };
}

test('on Windows the headless shell in LocalAppData is found before the one in ~/.cache', { skip, timeout: 60_000 }, async t => {
  const { folder, home, localAppData, shell, lookup } = await host(t);
  // ~/.cache holds the newer build: it is the order of the folders that decides.
  const local = await shell(path.join(localAppData, 'ms-playwright'), 1000, 'win32'), cached = await shell(path.join(home, '.cache/ms-playwright'), 9999, 'win32');
  assert.equal(await lookup('win32', { LOCALAPPDATA: localAppData }), local);
  // No LOCALAPPDATA, or none with a headless shell in it: ~/.cache as before.
  assert.equal(await lookup('win32', {}), cached);
  assert.equal(await lookup('win32', { LOCALAPPDATA: folder('empty') }), cached);
});

test('on Windows PLAYWRIGHT_BROWSERS_PATH still decides alone where the headless shell is looked up', { skip, timeout: 60_000 }, async t => {
  const { folder, home, localAppData, own, shell, lookup } = await host(t);
  await shell(path.join(localAppData, 'ms-playwright'), 9999, 'win32'); await shell(path.join(home, '.cache/ms-playwright'), 9999, 'win32');
  const chosen = await shell(folder('browsers'), 1000, 'win32');
  assert.equal(await lookup('win32', { LOCALAPPDATA: localAppData, PLAYWRIGHT_BROWSERS_PATH: folder('browsers') }), chosen);
  // Nothing there: Playwright's own Chromium, not the shells in LocalAppData or ~/.cache.
  assert.equal(await lookup('win32', { LOCALAPPDATA: localAppData, PLAYWRIGHT_BROWSERS_PATH: folder('empty') }), own);
});

test('LOCALAPPDATA is not looked at on other systems', { skip, timeout: 60_000 }, async t => {
  const { home, localAppData, shell, lookup } = await host(t);
  // Were it looked at, it would come first and hold the newer build.
  await shell(path.join(localAppData, 'ms-playwright'), 9999, process.platform);
  const cached = await shell(path.join(home, '.cache/ms-playwright'), 1000, process.platform);
  assert.equal(await lookup(process.platform, { LOCALAPPDATA: localAppData }), cached);
});

test('on Windows setup-runtime installs the shipped lockfile through cmd.exe and npm.cmd, with install scripts disabled', { skip, timeout: 60_000 }, async t => {
  const { folder, win32 } = await host(t);
  // Stand-ins first on PATH: cmd.exe notes its arguments and working directory and fails; npm must not be started directly.
  const bin = folder('bin'), runtime = folder('new runtime');
  await mkdir(bin);
  await writeFile(path.join(bin, 'cmd.exe'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${folder('cmd-arguments')}'\npwd > '${folder('cmd-directory')}'\nexit 17\n`, { mode: 0o700 });
  await writeFile(path.join(bin, 'npm'), `#!/bin/sh\necho started > '${folder('npm-started')}'\n`, { mode: 0o700 });
  const result = spawnSync(process.execPath, ['--require', win32, 'scripts/setup-runtime.mjs'], {
    env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, PASEO_SERVER_BROWSER_RUNTIME: runtime },
    encoding: 'utf8',
  });
  assert.deepEqual((await readFile(folder('cmd-arguments'), 'utf8')).trimEnd().split('\n'), ['/d', '/c', 'npm.cmd ci --ignore-scripts --no-audit --no-fund'], result.stderr);
  assert.equal((await readFile(folder('cmd-directory'), 'utf8')).trimEnd(), runtime);
  await assert.rejects(access(folder('npm-started')));
  // The shipped manifest and lockfile are in place before the install, and a failed install ends the script with an error.
  for (const file of ['package.json', 'package-lock.json']) assert.deepEqual(await readFile(path.join(runtime, file)), await readFile(path.join('runtime-deps', file)));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Runtime dependency installation failed/);
});
