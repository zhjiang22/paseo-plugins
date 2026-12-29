import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { execCommand } from "@getpaseo/plugin/server";

const CONSOLE_SERVER = "https://opencode.ai/console";
const ORGANIZATION_ID = /^(?:org|wrk)_[A-Za-z0-9]+$/;

export interface LocalDetectionDeps {
  env?: NodeJS.ProcessEnv;
  home?: string;
  exec?: (
    command: string,
    args: string[],
    env: NodeJS.ProcessEnv,
  ) => Promise<{ stdout: string }>;
  readText?: (path: string) => Promise<string>;
}

const metadataSchema = z
  .object({ server: z.string().optional(), orgID: z.string().optional() })
  .optional();
const credentialSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("key"), key: z.string().min(1), metadata: metadataSchema }),
  z.object({
    type: z.literal("oauth"),
    access: z.string().min(1),
    expires: z.number(),
    metadata: metadataSchema,
  }),
]);
const exportSchema = z.array(
  z.object({ integrationID: z.string(), active: z.boolean(), value: z.unknown() }),
);
const fileSchema = z.object({
  "opencode-go": z.object({ type: z.literal("api"), key: z.string().min(1) }).optional(),
});

const defaultExec: NonNullable<LocalDetectionDeps["exec"]> = async (command, args, env) => {
  const { stdout } = await execCommand(command, args, {
    timeout: 10_000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...env, NO_COLOR: "1" },
  });
  return { stdout };
};

/**
 * Secrets of the local OpenCode logins that Paseo's built-in OpenCode Go card displays, used only
 * to hide a duplicate manual Key from this plugin's cards. Never returns labels or writes secrets.
 * An unreadable or missing local OpenCode yields an empty list, so manual Keys still show.
 */
export async function readLocalOpenCodeSecrets(
  deps: LocalDetectionDeps = {},
): Promise<string[]> {
  try {
    const env = deps.env ?? process.env;
    const home = deps.home ?? homedir();
    const dataHome = env.XDG_DATA_HOME || join(env.HOME || home, ".local", "share");
    const authFile = join(dataHome, "opencode", "auth.json");
    const readText = deps.readText ?? ((path: string) => readFile(path, "utf8"));
    const exec = deps.exec ?? defaultExec;

    const fileKey = async (): Promise<string | null> => {
      try {
        const parsed = fileSchema.parse(JSON.parse(await readText(authFile)));
        return parsed["opencode-go"]?.key ?? null;
      } catch {
        return null;
      }
    };

    let exported: z.infer<typeof exportSchema> | null = null;
    try {
      const { stdout } = await exec("opencode", ["auth", "export", "--standalone"], env);
      exported = exportSchema.parse(JSON.parse(stdout));
    } catch {
      exported = null;
    }

    const secrets: string[] = [];
    if (exported) {
      const active = (integrationID: string) =>
        exported.find((entry) => entry.integrationID === integrationID && entry.active);
      const opencodeEntry = active("opencode");
      const goEntry = active("opencode-go");
      const opencodeSecret = opencodeEntry
        ? credentialSecret("opencode", opencodeEntry.value)
        : null;
      const goSecret = goEntry ? credentialSecret("opencode-go", goEntry.value) : null;
      if (opencodeSecret) secrets.push(opencodeSecret);
      if (goSecret) secrets.push(goSecret);
      else {
        const fallback = await fileKey();
        if (fallback) secrets.push(fallback);
      }
    } else {
      const fallback = await fileKey();
      if (fallback) secrets.push(fallback);
    }
    return [...new Set(secrets)];
  } catch {
    return [];
  }
}

function credentialSecret(integrationID: string, value: unknown): string | null {
  const parsed = credentialSchema.safeParse(value);
  if (!parsed.success) return null;
  const { data } = parsed;
  if (consoleServer(data.metadata?.server) !== CONSOLE_SERVER) return null;
  if (data.type === "key") return data.key;
  const orgID = data.metadata?.orgID;
  if (integrationID !== "opencode" || !orgID || !ORGANIZATION_ID.test(orgID)) return null;
  return data.access;
}

// OpenCode defaults a missing server to the Console and maps the retired host onto it.
function consoleServer(server: string | undefined): string {
  return (server ?? CONSOLE_SERVER).replace(
    /^https:\/\/console\.opencode\.ai(?=\/|$)/,
    CONSOLE_SERVER,
  );
}
