import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

// Paseo compiles the plugin from source on the daemon host after
// `npm ci --omit=dev` and injects only `@getpaseo/plugin`. Bundling a fixed
// `@getpaseo/client` copy pins the daemon handshake to one host version, and
// `requirements.paseo` then has to close its upper bound to stay honest. These
// guards keep the client a development dependency that is loaded from the
// running daemon at runtime.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function sourceFiles(): string[] {
  const files = ["index.client.tsx", "index.server.ts"];
  const walk = (rel: string) => {
    const absolute = join(root, rel);
    if (!statSync(absolute).isDirectory()) {
      files.push(rel);
      return;
    }
    for (const entry of readdirSync(absolute, { withFileTypes: true })) {
      const child = join(rel, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) files.push(child);
    }
  };
  for (const directory of ["server", "shared", "client"]) walk(directory);
  return files;
}

const STATIC_IMPORT = /(?:^|[\s;])(?:import|export)\s+(?:type\s+)?[^;]*?from\s*["'](@getpaseo\/client(?:\/[^"']*)?)["']/g;
const SIDE_EFFECT_IMPORT = /(?:^|[\s;])import\s+["'](@getpaseo\/client(?:\/[^"']*)?)["']/g;
const RUNTIME_IMPORT = /\b(?:import|require)\s*\(\s*["'](@getpaseo\/client(?:\/[^"']*)?)["']\s*\)/g;

test("运行时依赖：@getpaseo/client 不进 dependencies", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  assert.equal(pkg.dependencies?.["@getpaseo/client"], undefined);
  assert.ok(pkg.devDependencies?.["@getpaseo/client"], "@getpaseo/client 仍应在 devDependencies 供类型检查");
});

test("运行时依赖：源码不静态打包 @getpaseo/client", () => {
  const offenders: string[] = [];
  for (const file of sourceFiles()) {
    const source = readFileSync(join(root, file), "utf8");
    const matches = (regex: RegExp) => [...source.matchAll(regex)].map((match) => match[1]);
    for (const specifier of [...matches(STATIC_IMPORT), ...matches(SIDE_EFFECT_IMPORT), ...matches(RUNTIME_IMPORT)]) {
      offenders.push(`${relative(root, join(root, file))}: ${specifier}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test("daemon 客户端：从运行中的 Paseo 解析，而不是硬编码版本", () => {
  const source = readFileSync(join(root, "server", "daemon.ts"), "utf8");
  assert.match(source, /createRequire/, "应通过 createRequire 从 paseo 安装解析宿主 client");
  assert.match(source, /resolve\(\s*["']@getpaseo\/client\/node["']\s*\)/);
  assert.doesNotMatch(source, /appVersion\s*:\s*["']\d/, "appVersion 不能硬编码，应取宿主 client 的真实版本");
});
