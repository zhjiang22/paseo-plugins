import type { PluginServerContext } from "@getpaseo/plugin/server";
import { accountInputSchema } from "./shared/input.js";
import { accountsSettings } from "./shared/settings.js";
import { discoverAccounts, fetchAccountUsage } from "./server/usage.js";

// Paseo already polls every five minutes and caches automatic sources for five minutes by default.
// A one-minute source cache lets a reopened Usage view or a manual refresh pick up newer readings
// without adding extra vendor traffic on rapid queries.
const USAGE_CACHE_TTL_MS = 60_000;

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(accountsSettings);
  server.registerUsageSource({
    id: "opencode-multi-go",
    label: "OpenCode Go Keys",
    icon: "icon.svg",
    input: accountInputSchema,
    cacheTtlMs: USAGE_CACHE_TTL_MS,
    discover: () => discoverAccounts(settings),
    fetch: (input) => fetchAccountUsage(settings, input),
  });
  return () => {};
}
