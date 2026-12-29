import { createHash } from "node:crypto";
import { z } from "zod";
import type { PluginSettings } from "@getpaseo/plugin/server";
import {
  hashAccountKey,
  toneFromUsedPct,
  unavailable,
  windowFromUsedPct,
  type UsageAccount,
  type UsageReport,
} from "@getpaseo/plugin/server/usage";
import { accountInputSchema, type AccountInput } from "../shared/input.js";
import { accountsSettings, type AccountsSettings } from "../shared/settings.js";
import { readConsoleGo } from "./console.js";
import { readLocalOpenCodeSecrets } from "./local.js";
import { timeoutSignal } from "./timeout.js";

export type SettingsHandle = PluginSettings<typeof accountsSettings.schema>;
type LocalSecretReader = () => Promise<readonly string[]>;

const windowSchema = z.object({
  status: z.enum(["ok", "rate-limited"]),
  percent: z.number().finite(),
  resetsAt: z.iso.datetime(),
});
const responseSchema = z.object({
  usage: z.object({ rolling: windowSchema, weekly: windowSchema, monthly: windowSchema }),
});

async function readValues(settings: SettingsHandle): Promise<AccountsSettings> {
  const state = await settings.read();
  if (state.status !== "ready")
    throw new Error(`OpenCode Go API key settings are invalid: ${state.error}`);
  return state.values;
}

function keyFingerprint(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex").slice(0, 12);
}

/**
 * Every configured API Key is its own usage account, in configuration order, with exact duplicate
 * Keys kept once. By default this never reads local OpenCode, so configured Keys are
 * authoritative. Only when ignoreLocalOpenCode is off does it hide a configured Key matching the
 * current local OpenCode login, which Paseo's built-in OpenCode Go card already displays.
 */
export async function discoverAccounts(
  settings: SettingsHandle,
  readLocalSecrets: LocalSecretReader = readLocalOpenCodeSecrets,
): Promise<UsageAccount[]> {
  const values = await readValues(settings);
  if (!values.accounts.length) return [];

  const localSecrets = new Set<string>();
  if (!values.ignoreLocalOpenCode) {
    try {
      for (const secret of await readLocalSecrets()) {
        if (secret) localSecrets.add(secret);
      }
    } catch {
      // If the local OpenCode login cannot be read, show every configured Key.
    }
  }

  const usedLabels = new Set<string>();
  const seenKeys = new Set<string>();
  const accounts: UsageAccount[] = [];
  for (const account of values.accounts) {
    if (!values.ignoreLocalOpenCode && localSecrets.has(account.apiKey)) continue;
    if (seenKeys.has(account.apiKey)) continue;
    seenKeys.add(account.apiKey);
    accounts.push({
      key: hashAccountKey(`opencode-multi-usage\0${account.id}`),
      label: uniqueLabel(account.label || `Key ${accounts.length + 1}`, usedLabels),
      harness: "OpenCode",
      input: { accountId: account.id, fingerprint: keyFingerprint(account.apiKey) },
    });
  }
  return accounts;
}

function uniqueLabel(base: string, used: Set<string>): string {
  let label = base;
  let suffix = 2;
  while (used.has(label.toLowerCase())) label = `${base} ${suffix++}`;
  used.add(label.toLowerCase());
  return label;
}

export async function fetchAccountUsage(
  settings: SettingsHandle,
  input: unknown,
  fetchApi: typeof fetch = fetch,
): Promise<UsageReport> {
  const parsed: AccountInput = accountInputSchema.parse(input);
  const values = await readValues(settings);
  const account = values.accounts.find((candidate) => candidate.id === parsed.accountId);
  if (!account) throw new Error("OpenCode Go API Key no longer exists");
  return readKey(account.apiKey, fetchApi);
}

/**
 * A key reads the Console meters first, since the usage API floors each percent. Any Console
 * failure falls through to the usage API, which decides what the key's errors mean. The Console
 * gets a short budget so the usage API still answers within the daemon's 20 second refresh.
 */
async function readKey(key: string, fetchApi: typeof fetch): Promise<UsageReport> {
  const fromConsole = await readConsoleGo({ token: key }, fetchApi, 3_000).catch(() => null);
  if (fromConsole?.status === "available") return fromConsole;
  const response = await fetchApi("https://opencode.ai/zen/go/v1/usage", {
    headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
    signal: timeoutSignal(15_000),
  });
  if (response.status === 401 || response.status === 403)
    return unavailable({ kind: "rejected", status: response.status, refreshedBy: "opencode" });
  if (!response.ok) throw new Error(`OpenCode Go usage API returned ${response.status}`);
  const data = responseSchema.parse(await response.json());
  const windows = (
    [
      // The rolling window's length is not reported, so its percent stands without a name.
      ["rolling", "Rolling", "", data.usage.rolling],
      ["weekly", "Weekly", "wk", data.usage.weekly],
      ["monthly", "Monthly", "mo", data.usage.monthly],
    ] as const
  ).map(([id, label, shortLabel, value]) =>
    windowFromUsedPct({
      id,
      label,
      shortLabel,
      utilizationPct: value.percent,
      resetsAt: value.resetsAt,
      tone: toneFromUsedPct(value.percent),
    }),
  );
  return { status: "available", planLabel: "Go", windows };
}
