import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPackage } from "../server/channels/runtime-loader.ts";

/** Creates a fake installed plugin directory exposing one CommonJS fixture package. */
async function fakePlugin(name: string): Promise<{ home: string; directory: string }> {
  const home = await mkdtemp(join(tmpdir(), "paseo-im-runtime-"));
  const directory = join(home, "plugins", "paseo-im", "install-id", "checkout");
  const packageDirectory = join(directory, "node_modules", name);
  await mkdir(packageDirectory, { recursive: true });
  await writeFile(join(directory, "package.json"), JSON.stringify({ name: "paseo-im", private: true }));
  await writeFile(
    join(packageDirectory, "package.json"),
    JSON.stringify({ name, version: "1.0.0", main: "index.js" }),
  );
  await writeFile(join(packageDirectory, "index.js"), "module.exports = { fixture: true };");
  return { home, directory };
}

async function withPaseoHome<T>(home: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env.PASEO_HOME;
  process.env.PASEO_HOME = home;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
    await rm(home, { recursive: true, force: true });
  }
}

test("运行时装载：从 config.json 记录的插件目录解析依赖", async () => {
  const { home, directory } = await fakePlugin("paseo-im-fixture-config");
  await writeFile(
    join(home, "config.json"),
    JSON.stringify({ plugins: { "paseo-im": { path: directory } } }),
  );
  await withPaseoHome(home, async () => {
    const loaded = await loadPackage<{ default?: { fixture?: boolean } }>("paseo-im-fixture-config");
    assert.equal(loaded.default?.fixture, true);
  });
});

test("运行时装载：config.json 缺失时回退到托管安装目录", async () => {
  const { home } = await fakePlugin("paseo-im-fixture-scan");
  await withPaseoHome(home, async () => {
    const loaded = await loadPackage<{ default?: { fixture?: boolean } }>("paseo-im-fixture-scan");
    assert.equal(loaded.default?.fixture, true);
  });
});

test("运行时装载：依赖不存在时报出尝试过的目录", async () => {
  const { home } = await fakePlugin("paseo-im-fixture-unused");
  await withPaseoHome(home, async () => {
    await assert.rejects(loadPackage("paseo-im-fixture-missing"), /Cannot resolve paseo-im-fixture-missing/);
  });
});
