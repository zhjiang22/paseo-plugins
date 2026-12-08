import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { test } from 'node:test';

const json = async (file: string) => JSON.parse(await readFile(new URL(`../${file}`, import.meta.url), 'utf8'));

test('the host runtime ships an exact, locked dependency tree from the public npm registry', async () => {
  const pkg = await json('runtime-deps/package.json');
  const lock = await json('runtime-deps/package-lock.json');
  assert.equal(lock.lockfileVersion, 3);
  assert.deepEqual(lock.packages[''].dependencies, pkg.dependencies);
  for (const [name, version] of Object.entries(pkg.dependencies as Record<string, string>)) {
    assert.match(version, /^\d+\.\d+\.\d+$/, `${name} is pinned to one version`);
    assert.equal(lock.packages[`node_modules/${name}`]?.version, version, `${name} is locked at ${version}`);
  }
  const entries = Object.entries(lock.packages as Record<string, { resolved?: string; integrity?: string }>).filter(([key]) => key);
  for (const [key, entry] of entries) {
    assert.match(entry.resolved ?? '', /^https:\/\/registry\.npmjs\.org\//, `${key} resolves from registry.npmjs.org`);
    assert.match(entry.integrity ?? '', /^sha512-/, `${key} carries an integrity hash`);
  }
  // The plugin loads these from the runtime directory, so they must be part of the locked tree too.
  for (const name of ['playwright', 'playwright-core', 'jsdom', '@mozilla/readability', 'turndown', '@playwright/mcp']) {
    assert.ok(lock.packages[`node_modules/${name}`], `${name} is locked`);
  }
});

test('setup-runtime installs the shipped lockfile with npm ci and install scripts disabled', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'browser npm '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const windows = process.platform === 'win32';
  await writeFile(path.join(root, windows ? 'npm.cmd' : 'npm'), windows
    ? '@echo off\r\necho %*\r\nexit /b 17\r\n'
    : '#!/bin/sh\necho "$@"\nexit 17\n', { mode: 0o700 });
  const runtime = path.join(root, 'runtime');
  const result = spawnSync(process.execPath, ['scripts/setup-runtime.mjs'], {
    env: { ...process.env, PATH: root + path.delimiter + process.env.PATH, PASEO_SERVER_BROWSER_RUNTIME: runtime },
    encoding: 'utf8',
  });
  assert.match(result.stdout, /^ci --ignore-scripts --no-audit --no-fund\r?$/m, result.stderr);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Runtime dependency installation failed/);
  for (const file of ['package.json', 'package-lock.json']) {
    assert.deepEqual(await readFile(path.join(runtime, file)), await readFile(path.join('runtime-deps', file)));
  }
});
