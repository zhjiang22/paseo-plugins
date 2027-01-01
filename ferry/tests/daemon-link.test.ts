import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { connectDaemon, installAnchors, readDaemonAddress } from "../server/daemon-link";
import { scratchDir } from "./harness";

type Address = { endpoint: string; token?: string };
// The command is plain JavaScript and has its own copy of the sign-in and of the client lookup: every case below goes
// through both.
const cli = (await import(pathToFileURL(resolve(dirname(fileURLToPath(import.meta.url)), "../bin/ferry.mjs")).href)) as { readDaemonAddress(home: string): Promise<Address>; connect(): Promise<unknown> };
const BOTH = [
  ["the plugin", readDaemonAddress],
  ["the command", cli.readDaemonAddress],
] as const;

const SOCKET = "/run/user/1000/paseo/owner-0123456789abcdef.sock";
const TOKEN = "T".repeat(43);
const LOCK = { pid: 4000, startedAt: "2026-12-29T10:00:00.000Z", hostname: "host", uid: 1000, serverId: "srv-1", listen: "127.0.0.1:6767" };
/** Published by a worker that runs (this process) under the supervisor of LOCK. */
const WORKER = { pid: process.pid, supervisorPid: 4000, serverId: "srv-1", ownerEndpoint: SOCKET, startedAt: LOCK.startedAt };

/** A `$PASEO_HOME` with these files in it. */
function homeWith(files: { lock?: object; worker?: object; credential?: string }): string {
  const home = scratchDir("paseo-home-");
  if (files.lock) writeFileSync(join(home, "paseo.pid"), JSON.stringify(files.lock));
  if (files.worker) writeFileSync(join(home, "worker-owner-endpoint.json"), JSON.stringify(files.worker));
  if (files.credential !== undefined) writeFileSync(join(home, "local-credential"), files.credential);
  return home;
}

describe.each(BOTH)("how %s signs in to the daemon on this machine", (_name, read) => {
  it.each<[string, Parameters<typeof homeWith>[0], Address]>([
    ["through the owner socket, with nothing to sign in with", { lock: { ...LOCK, ownerEndpoint: SOCKET } }, { endpoint: SOCKET }],
    ["through the owner socket although an old credential lies about", { lock: { ...LOCK, ownerEndpoint: SOCKET }, credential: TOKEN }, { endpoint: SOCKET }],
    ["through the socket its worker published, under a supervisor from before 0.22", { lock: LOCK, worker: WORKER }, { endpoint: SOCKET }],
    ["with the local credential before 0.22", { lock: LOCK, credential: `${TOKEN}\n` }, { endpoint: LOCK.listen, token: TOKEN }],
    ["past the socket of a worker that is gone", { lock: LOCK, worker: { ...WORKER, pid: 2 ** 30 }, credential: TOKEN }, { endpoint: LOCK.listen, token: TOKEN }],
    ["past the socket of another supervisor's worker", { lock: LOCK, worker: { ...WORKER, supervisorPid: 4001 }, credential: TOKEN }, { endpoint: LOCK.listen, token: TOKEN }],
    ["past the socket of another daemon", { lock: LOCK, worker: { ...WORKER, serverId: "srv-2" }, credential: TOKEN }, { endpoint: LOCK.listen, token: TOKEN }],
  ])("%s", async (_case, files, address) => {
    expect(await read(homeWith(files))).toEqual(address);
  });

  it.each<[string, Parameters<typeof homeWith>[0], RegExp]>([
    ["the daemon is not running", {}, /Is the daemon running\?/],
    ["it does not listen yet", { lock: { ...LOCK, listen: null } }, /has no listen address/],
    ["it offers neither a socket nor a credential", { lock: LOCK }, /offers no local sign-in/],
    ["the credential is none", { lock: LOCK, credential: "not-a-credential" }, /offers no local sign-in/],
  ])("says so when %s", async (_case, files, message) => {
    const error = await read(homeWith(files)).then(
      () => null,
      (reason: Error) => reason,
    );
    expect(error?.message).toMatch(message);
    expect(error?.message).not.toContain("not-a-credential");
  });
});

describe("connecting", () => {
  const environment = { PATH: process.env.PATH, PASEO_HOME: process.env.PASEO_HOME };
  afterAll(() => void Object.assign(process.env, environment));

  // A Paseo of which only the client is there. It writes down how it was called, and refuses when told to.
  let seen = "";
  let paseo = "";
  beforeEach(() => {
    const root = scratchDir("paseo-");
    const client = join(root, "node_modules", "@getpaseo", "client");
    mkdirSync(client, { recursive: true });
    seen = join(root, "seen.json");
    paseo = join(root, "paseo");
    writeFileSync(paseo, "");
    chmodSync(paseo, 0o755);
    writeFileSync(join(client, "package.json"), JSON.stringify({ name: "@getpaseo/client", version: "0.22.4", type: "module", exports: { ".": "./index.js", "./node": "./node.js" } }));
    writeFileSync(join(client, "index.js"), "export const createPaseoApi = () => ({});");
    writeFileSync(
      join(client, "node.js"),
      `import { existsSync, writeFileSync } from "node:fs";
      export const createHostClient = (endpoint, config) => {
        const seen = { endpoint, ...config, localCredential: config.localCredential?.(), closed: false };
        const save = () => writeFileSync(${JSON.stringify(seen)}, JSON.stringify(seen));
        save();
        return { connect: async () => { if (existsSync(${JSON.stringify(join(root, "refuse"))})) throw new Error("refused"); }, close: async () => { seen.closed = true; save(); } };
      };`,
    );
  });
  const called = () => JSON.parse(readFileSync(seen, "utf8")) as Record<string, unknown>;
  const ways: [string, (home: string) => Promise<unknown>][] = [
    ["the plugin", async (home) => connectDaemon({ home, anchors: await installAnchors({ PATH: dirname(paseo) }, []) })],
    [
      "the command",
      (home) => {
        Object.assign(process.env, { PATH: dirname(paseo), PASEO_HOME: home });
        return cli.connect();
      },
    ],
  ];

  it.each(ways)("%s gives the owner socket no credential", async (_name, connect) => {
    await connect(homeWith({ lock: { ...LOCK, ownerEndpoint: SOCKET }, credential: TOKEN }));
    expect(called()).toMatchObject({ endpoint: SOCKET, clientType: "cli", appVersion: "0.22.4", reconnect: { enabled: false } });
    expect(readFileSync(seen, "utf8")).not.toContain(TOKEN);
  });

  it.each(ways)("%s gives the credential under the name each client knows", async (_name, connect) => {
    await connect(homeWith({ lock: LOCK, credential: TOKEN }));
    expect(called()).toMatchObject({ endpoint: LOCK.listen, localCredential: TOKEN, legacyLocalCredential: TOKEN });
  });

  it.each(ways)("%s never brings a password or a device key of its own", async (_name, connect) => {
    for (const files of [{ lock: { ...LOCK, ownerEndpoint: SOCKET } }, { lock: LOCK, credential: TOKEN }]) {
      await connect(homeWith(files));
      expect(Object.keys(called()).filter((key) => /password|device|invite/i.test(key))).toEqual([]);
    }
  });

  describe("on Windows", () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    beforeEach(() => void Object.defineProperty(process, "platform", { ...platform, value: "win32" }));
    afterEach(() => void Object.defineProperty(process, "platform", platform));

    // `npm install -g` writes three shims next to node_modules, not links into the package, and the client is inside the
    // CLI's own folder. Other installers leave only one of them.
    const shims = [["paseo", "paseo.cmd", "paseo.ps1"], ["paseo.cmd"], ["paseo.exe"]];
    it.each(ways.flatMap(([name, connect]) => shims.map((files) => [name, files.join(", "), files, connect] as const)))("%s finds the client inside the CLI next to %s", async (_name, _files, files, connect) => {
      const packages = join(dirname(paseo), "node_modules", "@getpaseo");
      mkdirSync(join(packages, "cli", "node_modules", "@getpaseo"), { recursive: true });
      writeFileSync(join(packages, "cli", "package.json"), JSON.stringify({ name: "@getpaseo/cli", version: "0.22.4", type: "module", bin: { paseo: "bin/paseo" } }));
      renameSync(join(packages, "client"), join(packages, "cli", "node_modules", "@getpaseo", "client"));
      rmSync(paseo);
      for (const file of files) writeFileSync(join(dirname(paseo), file), "");
      await connect(homeWith({ lock: { ...LOCK, ownerEndpoint: SOCKET } }));
      expect(called()).toMatchObject({ endpoint: SOCKET, appVersion: "0.22.4" });
    });
  });

  it("says why it could not connect, without the credential, and leaves no connection behind", async () => {
    writeFileSync(join(dirname(paseo), "refuse"), "");
    const error = await connectDaemon({ home: homeWith({ lock: LOCK, credential: TOKEN }), anchors: [paseo] }).then(() => null, (reason: Error) => reason);
    expect(error?.message).toBe(`Cannot connect to the daemon (${LOCK.listen}): refused`);
    expect(called().closed).toBe(true);
  });
});
