import { maskAccount, quotaSourceName, quotaWindowReset } from "./quota";

/**
 * 所有主机 → 配置: what each host the app is connected to has, and where the hosts differ. Read-only, from what Paseo's client
 * API reports for any host: `providers.snapshot()` and `providers.listUsage()`. A host's plugins are only in its daemon config,
 * which can hold provider keys and never reaches the client (shared/profiles.ts), so they are not compared.
 */

/** One provider as a host reports it; `disabled` is a provider switched off there, whatever its status says. */
export type ProviderState = "ready" | "loading" | "error" | "unavailable" | "disabled";
export interface HostProvider { id: string; label: string; state: ProviderState }
export interface HostUsageWindow { id: string; label: string; usedPct: number; resetsAt: string | null }
/** One account a host reads the usage of, with the windows that have a share. */
export interface HostUsage { id: string; provider: string; windows: HostUsageWindow[] }
/** One thing read from a host: not yet, read, or why not. A host that is not read at all has no inventory. */
export type Part<Value> = { state: "loading" } | { state: "ready"; value: Value } | { state: "failed"; error: string };
/** `off`: usage is switched off on that host. */
export interface HostInventory { providers: Part<HostProvider[]>; usage: Part<HostUsage[] | "off"> }

const record = (value: unknown): Record<string, unknown> | null => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const text = (value: unknown): string => typeof value === "string" ? value.trim() : "";
const finite = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) ? value : null;
const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);

/** `providers.snapshot()`. Throws on an answer without a list: that host is unknown, not without providers. */
export function readProviders(result: unknown): HostProvider[] {
  const entries = record(result)?.entries;
  if (!Array.isArray(entries)) throw new Error("No provider list in the answer");
  return entries.flatMap(item => {
    const entry = record(item), id = text(entry?.provider);
    if (!entry || !id) return [];
    const status = entry.status;
    const state: ProviderState = entry.enabled === false ? "disabled" : status === "ready" || status === "loading" || status === "error" ? status : "unavailable";
    return [{ id, label: text(entry.label) || id, state }];
  }).sort(byId);
}

/**
 * `providers.listUsage()`: the accounts that report a window. An account's name can be an e-mail address ("Claude (a@b.c)"): as on
 * the Quota board it is left out, and masked where one source lists several accounts.
 */
export function readUsage(result: unknown): HostUsage[] {
  const providers = record(result)?.providers;
  if (!Array.isArray(providers)) throw new Error("No usage list in the answer");
  const sources = providers.map(item => text(record(item)?.providerId));
  return providers.flatMap((item, index) => {
    const entry = record(item), id = sources[index]!;
    if (!entry || !id || entry.status !== "available" || !Array.isArray(entry.windows)) return [];
    const windows = entry.windows.flatMap((value): HostUsageWindow[] => {
      const window = record(value), windowId = text(window?.id);
      if (!window || !windowId) return [];
      const left = finite(window.remainingPct), usedPct = finite(window.usedPct) ?? (left === null ? null : 100 - left);
      return usedPct === null ? [] : [{ id: windowId, label: text(window.label), usedPct, resetsAt: text(window.resetsAt) || null }];
    });
    const name = text(entry.displayName), source = quotaSourceName(name, id), account = sources.filter(other => other === id).length > 1 ? maskAccount(name) : null;
    return windows.length ? [{ id: `${id}:${index}`, provider: account ? `${source} (${account})` : source, windows }] : [];
  });
}

/** A host with usage switched off refuses `providers.listUsage()` with this sentence; its error code is the one of any failed read. */
export const usageSwitchedOff = (error: unknown): boolean => /\busage is off on this host\b/i.test(error instanceof Error ? error.message : String(error));

/** `reset`: every window's reset time has passed since the reading, so its share says nothing about the window running now. */
export interface HostUsageLine { id: string; provider: string; window: HostUsageWindow; reset: boolean }
/** Each account's fullest window, fullest first. A window whose reset time has passed counts only where there is no other, and comes last. */
export function usageLines(accounts: readonly HostUsage[], now: number): HostUsageLine[] {
  return accounts.map(({ id, provider, windows }) => {
    const live = windows.filter(window => !quotaWindowReset({ state: "live", resetsAt: window.resetsAt }, now));
    return { id, provider, window: (live.length ? live : windows).reduce((fullest, window) => window.usedPct > fullest.usedPct ? window : fullest), reset: !live.length };
  }).sort((a, b) => Number(a.reset) - Number(b.reset) || b.window.usedPct - a.window.usedPct || byId(a, b));
}

/** A cell of the comparison: a provider on one host. `unknown` is never counted as missing or as a difference. */
export type ProviderCell = Exclude<ProviderState, "loading"> | "missing" | "unknown";
export interface CompareRow {
  id: string; label: string;
  /** In the order of the hosts given. */
  cells: ProviderCell[];
  differs: boolean;
}
export interface Comparison {
  rows: CompareRow[];
  /** How many hosts could be read: below two there is nothing to compare. */
  known: number;
}

/**
 * Providers across `hosts` (server ids, in the order shown). A host with no inventory, or whose read is under way or failed, is
 * `unknown` in every row; so is a provider a host is still checking.
 */
export function compareHosts(hosts: readonly string[], inventories: ReadonlyMap<string, HostInventory>): Comparison {
  const labels = new Map<string, string>();
  const lists = hosts.map(host => {
    const part = inventories.get(host)?.providers;
    if (part?.state !== "ready") return null;
    return new Map(part.value.map(item => { if (!labels.has(item.id)) labels.set(item.id, item.label); return [item.id, item.state === "loading" ? "unknown" : item.state] as const; }));
  });
  const rows = [...labels].map(([id, label]): CompareRow => {
    const cells = lists.map((list): ProviderCell => list ? list.get(id) ?? "missing" : "unknown");
    return { id, label, cells, differs: new Set(cells.filter(value => value !== "unknown")).size > 1 };
  });
  rows.sort((a, b) => Number(b.differs) - Number(a.differs) || a.label.localeCompare(b.label) || byId(a, b));
  return { rows, known: lists.filter(Boolean).length };
}

/** A row read as a list: each value with the positions of the hosts that have it, in the given order. */
export function groupCells(cells: readonly ProviderCell[], order: readonly ProviderCell[]): Array<{ cell: ProviderCell; hosts: number[] }> {
  return order.flatMap(cell => {
    const hosts = cells.flatMap((value, index) => value === cell ? [index] : []);
    return hosts.length ? [{ cell, hosts }] : [];
  });
}
