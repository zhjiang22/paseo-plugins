import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

/** Manifest id; also the key the daemon records this plugin under in config.json. */
const PLUGIN_ID = "paseo-im";

/**
 * Load a node_modules package at runtime instead of letting the daemon's
 * server bundler inline it. Needed for SDKs whose code references bare
 * `__dirname` or `import.meta`: the daemon executes the CJS bundle inside a
 * plain function scope, where neither is defined.
 *
 * The specifier is only present as a runtime string, so the bundler keeps
 * this call opaque. Resolution must be anchored to this plugin's own
 * directory so its `node_modules` is visible: since Paseo 0.19 the plugin
 * server runs inside the daemon's shared `plugin-process.js`, so
 * `process.argv[1]` points into the app bundle, not into the plugin.
 */
function paseoHome(): string {
  return process.env.PASEO_HOME || join(homedir(), ".paseo");
}

/** Candidate directories holding this plugin's package.json and node_modules. */
function pluginDirectories(): string[] {
  const directories: string[] = [];

  const configured = process.env.PASEO_PLUGIN_DIR;
  if (configured) directories.push(configured);

  // The daemon writes the directory it compiled from into config.json; this
  // covers both git checkouts and npm installs, and follows plugin updates.
  try {
    const config = JSON.parse(readFileSync(join(paseoHome(), "config.json"), "utf8")) as {
      plugins?: Record<string, { path?: unknown }>;
    };
    const path = config.plugins?.[PLUGIN_ID]?.path;
    if (typeof path === "string" && isAbsolute(path)) directories.push(path);
  } catch {
    // Missing or unreadable config: fall through to the install-layout scan.
  }

  // Managed git installs live at `<home>/plugins/<id>/<uuid>/checkout`. Older
  // checkouts may linger after an update, so try every one in turn.
  try {
    const root = join(paseoHome(), "plugins", PLUGIN_ID);
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory()) directories.push(join(root, entry.name, "checkout"));
    }
  } catch {
    // No managed installation here.
  }

  // Pre-0.19 daemons launched the plugin with its own entry as argv[1].
  const entry = process.argv[1];
  if (entry && isAbsolute(entry)) directories.push(dirname(entry));

  return [...new Set(directories)];
}

function resolvePackage(name: string): string {
  const failures: string[] = [];
  for (const directory of pluginDirectories()) {
    try {
      return createRequire(join(directory, "package.json")).resolve(name);
    } catch (error) {
      failures.push(`${directory}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`Cannot resolve ${name} from the plugin directory (${failures.join("; ")})`);
}

export async function loadPackage<T = Record<string, unknown>>(name: string): Promise<T> {
  const entry = resolvePackage(name);
  return (await import(pathToFileURL(entry).href)) as T;
}
