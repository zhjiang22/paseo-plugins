// Importing a provider session into a given workspace (native continuation), setting an imported agent's mode, model,
// thinking and name, and stopping a running turn. From Paseo 0.23 the client a plugin is given does all of it
// (`clientLink`). Before, it takes a second connection to this daemon (`connectDaemon`): Paseo's `paseo agent import`
// CLI cannot name the workspace, and the daemon then picks the oldest workspace of that directory, often another one.
//
// The second connection loads the daemon's own @getpaseo/client (never a bundled copy, so it always speaks the daemon's
// protocol) and gets in exactly like the paseo CLI on this machine: through the owner socket the daemon publishes from
// 0.22, else with `$PASEO_HOME/local-credential`. These are Paseo internals: when any of it is missing, native
// continuation is unavailable and Ferry hands over instead.

import { access, readFile, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { PLUGIN_ID } from "../shared/plugin-id";
import { paseoHome } from "./i18n-server";
import type { AgentLike, PaseoLike } from "./types";

export interface ImportAgentRequest {
  providerId: string;
  providerHandleId: string;
  cwd: string;
  workspaceId?: string;
  labels?: Record<string, string>;
}

/** The part of the daemon client this plugin uses. */
export interface DaemonLink {
  importAgent(input: ImportAgentRequest): Promise<AgentLike>;
  setAgentMode(agentId: string, modeId: string): Promise<unknown>;
  setAgentModel(agentId: string, modelId: string | null): Promise<unknown>;
  setAgentThinkingOption(agentId: string, thinkingOptionId: string | null): Promise<unknown>;
  updateAgent(agentId: string, updates: { name?: string; labels?: Record<string, string> }): Promise<unknown>;
  cancelAgent(agentId: string): Promise<unknown>;
  close(): Promise<unknown>;
}

interface HostClientModule {
  createHostClient(
    connection: string,
    config: {
      clientId: string;
      clientType: string;
      appVersion: string;
      localCredential?: () => string | undefined;
      legacyLocalCredential?: string;
      connectTimeoutMs: number;
      reconnect: { enabled: boolean };
    },
  ): DaemonLink & { connect(): Promise<void> };
}

/** The same on the client a plugin is given, which has all of it from Paseo 0.23; null before. */
export function clientLink({ agents }: PaseoLike): DaemonLink | null {
  if (!agents.import) return null;
  return {
    async importAgent(input) {
      const handle = await agents.import!(input);
      const agent = handle.current() ?? (await handle.refresh())?.agent;
      if (!agent) throw new Error("The imported agent is gone.");
      return agent;
    },
    setAgentMode: (agentId, modeId) => agents.ref(agentId).applyConfig!({ modeId }),
    setAgentModel: (agentId, model) => agents.ref(agentId).applyConfig!({ model }),
    setAgentThinkingOption: (agentId, thinkingOptionId) => agents.ref(agentId).applyConfig!({ thinkingOptionId }),
    updateAgent: (agentId, { name, labels }) => agents.ref(agentId).update!({ ...(name ? { title: name } : {}), ...(labels ? { labels } : {}) }),
    cancelAgent: (agentId) => agents.ref(agentId).cancel!(),
    close: async () => undefined,
  };
}

/** Not `plugin:…`: the daemon keeps that prefix for plugin sessions. */
export const LINK_CLIENT_ID = `${PLUGIN_ID}-link`;

/** The daemon's home, resolved the way Paseo does (and the same one the language folder uses). */
export { paseoHome };

const paseoCommands = (platform: NodeJS.Platform): readonly string[] => (platform === "win32" ? ["paseo", "paseo.cmd", "paseo.exe"] : ["paseo"]);

/** Files of the running Paseo to resolve the client from: this process (run by @getpaseo/server), then `paseo` on PATH. */
export async function installAnchors(
  env: NodeJS.ProcessEnv = process.env,
  argv: readonly string[] = process.argv,
  platform: NodeJS.Platform = process.platform,
): Promise<string[]> {
  const anchors: string[] = [];
  if (argv[1]) anchors.push(argv[1]);
  const names = paseoCommands(platform);
  for (const directory of (env.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    for (const name of names) {
      const candidate = join(directory, name);
      try {
        await access(candidate);
        anchors.push(await realpath(candidate));
        return anchors;
      } catch {
        // Not here.
      }
    }
  }
  return anchors;
}

/** Resolves `@getpaseo/client/node` from an anchor, following `@getpaseo/cli` when npm nested the client (Windows shims). */
function resolveClientFromAnchor(anchor: string): string | null {
  const req = createRequire(anchor);
  try {
    return req.resolve("@getpaseo/client/node");
  } catch {
    try {
      const cliPackage = req.resolve("@getpaseo/cli/package.json");
      return createRequire(cliPackage).resolve("@getpaseo/client/node");
    } catch {
      return null;
    }
  }
}

/** The daemon's @getpaseo/client/node entry and its version. */
export async function resolveHostClient(anchors: readonly string[]): Promise<{ entry: string; version: string | null }> {
  for (const anchor of anchors) {
    const entry = resolveClientFromAnchor(anchor);
    if (!entry) continue;
    return { entry, version: await packageVersion(entry, "@getpaseo/client") };
  }
  throw new Error("Paseo's own @getpaseo/client was not found (the plugin runs inside the Paseo daemon, or `paseo` is on PATH).");
}

async function packageVersion(file: string, name: string): Promise<string | null> {
  let directory = dirname(file);
  for (let depth = 0; depth < 8; depth += 1) {
    try {
      const manifest = JSON.parse(await readFile(join(directory, "package.json"), "utf8")) as { name?: string; version?: string };
      if (manifest.name === name) return manifest.version ?? null;
    } catch {
      // Keep walking up.
    }
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return null;
}

async function readRecord(path: string): Promise<Record<string, unknown> | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown> | null;
  } catch {
    return null;
  }
}

function isRunning(pid: unknown): boolean {
  try {
    return typeof pid === "number" && process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Where the paseo CLI on this machine connects, and what it signs in with (bin/ferry.mjs has the same):
 * - the owner socket named in paseo.pid, which needs nothing (Paseo 0.22 and later);
 * - the one its worker published beside it: after an update in place, a supervisor from before 0.22 leaves it out;
 * - the listen address with the local credential, which the daemon wrote before 0.22.
 * There is no other way in: without these the CLI would enroll a device key, which is not Ferry's to do.
 */
export async function readDaemonAddress(home: string): Promise<{ endpoint: string; token?: string }> {
  const file = join(home, "paseo.pid");
  const lock = await readRecord(file);
  if (!lock) throw new Error(`Cannot read the daemon's address (${file}). Is the daemon running?`);
  if (typeof lock.listen !== "string" || !lock.listen) throw new Error(`${file} has no listen address.`);
  if (typeof lock.ownerEndpoint === "string" && lock.ownerEndpoint) return { endpoint: lock.ownerEndpoint };
  const worker = await readRecord(join(home, "worker-owner-endpoint.json"));
  if (worker && typeof worker.ownerEndpoint === "string" && worker.supervisorPid === lock.pid && worker.serverId === lock.serverId && isRunning(worker.pid)) {
    return { endpoint: worker.ownerEndpoint };
  }
  const token = (await readFile(join(home, "local-credential"), "utf8").catch(() => "")).trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error(`The daemon offers no local sign-in: ${file} names no owner socket, and there is no usable local credential.`);
  return { endpoint: lock.listen, token };
}

export async function connectDaemon(options: { home?: string; timeoutMs?: number; anchors?: readonly string[] } = {}): Promise<DaemonLink> {
  const home = options.home ?? paseoHome();
  const { endpoint, token } = await readDaemonAddress(home);
  const { entry, version } = await resolveHostClient(options.anchors ?? (await installAnchors()));
  // A runtime path: the bundler leaves it alone and Node loads the daemon's own copy with its own dependencies.
  const module = (await import(pathToFileURL(entry).href)) as HostClientModule;
  const client = module.createHostClient(endpoint, {
    clientId: LINK_CLIENT_ID,
    clientType: "cli",
    appVersion: version ?? "0.0.0",
    // The client files may be newer than the running daemon: from 0.22 they take the credential under the second name.
    ...(token ? { localCredential: () => token, legacyLocalCredential: token } : {}),
    connectTimeoutMs: options.timeoutMs ?? 15_000,
    reconnect: { enabled: false },
  });
  try {
    await client.connect();
  } catch (error) {
    await client.close().catch(() => undefined);
    throw new Error(`Cannot connect to the daemon (${endpoint}): ${error instanceof Error ? error.message : String(error)}`);
  }
  return client;
}
