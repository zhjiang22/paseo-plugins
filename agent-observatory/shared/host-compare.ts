/**
 * 所有主机 → 对比: what each host the app is connected to has, and where the hosts differ. Read-only, from what Paseo's client
 * API reports for any host: `providers.snapshot()`, `providers.listUsage()` and `config.get()`. That API has neither a host's
 * Paseo version nor its plugins' versions, so neither is shown.
 */

/** One provider as a host reports it; `disabled` is a provider switched off there, whatever its status says. */
export type ProviderState = "ready" | "loading" | "error" | "unavailable" | "disabled";
export interface HostProvider { id: string; label: string; state: ProviderState }
/** A plugin configured on a host; `on` is false when it, or all plugins on that host, are switched off. */
export interface HostPlugin { id: string; on: boolean }
export interface HostUsageLine { id: string; provider: string; window: string; label: string; usedPct: number }
/** One thing read from a host: not yet, read, or why not. A host that is not read at all has no inventory. */
export type Part<Value> = { state: "loading" } | { state: "ready"; value: Value } | { state: "failed"; error: string };
export interface HostInventory { providers: Part<HostProvider[]>; plugins: Part<HostPlugin[]>; usage: Part<HostUsageLine[]> }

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
 * `config.get()`: the configured plugins by id. Only ids and switches are kept — the rest of a daemon's config (paths, provider
 * environments) is dropped here. Throws when the daemon reports no plugin record: unknown, not "no plugins".
 */
export function readPlugins(result: unknown): HostPlugin[] {
  const config = record(record(result)?.config), plugins = record(config?.plugins);
  if (!config || !plugins) throw new Error("This host does not report its plugins");
  return Object.entries(plugins).map(([id, source]) => ({ id, on: config.pluginsEnabled !== false && record(source)?.enabled !== false })).sort(byId);
}

/** `providers.listUsage()`: the fullest window of each provider that reports one, fullest first. */
export function readUsage(result: unknown): HostUsageLine[] {
  const providers = record(result)?.providers;
  if (!Array.isArray(providers)) throw new Error("No usage list in the answer");
  return providers.flatMap((item, index) => {
    const entry = record(item), id = text(entry?.providerId);
    if (!entry || !id || entry.status !== "available" || !Array.isArray(entry.windows)) return [];
    let fullest: HostUsageLine | null = null;
    for (const value of entry.windows) {
      const window = record(value), windowId = text(window?.id);
      if (!window || !windowId) continue;
      const left = finite(window.remainingPct), usedPct = finite(window.usedPct) ?? (left === null ? null : 100 - left);
      if (usedPct === null || fullest && usedPct <= fullest.usedPct) continue;
      fullest = { id: `${id}:${index}`, provider: text(entry.displayName) || id, window: windowId, label: text(window.label), usedPct };
    }
    return fullest ? [fullest] : [];
  }).sort((a, b) => b.usedPct - a.usedPct || byId(a, b));
}

/** A cell of the comparison: what one host has of one thing. `unknown` is never counted as missing or as a difference. */
export type ProviderCell = Exclude<ProviderState, "loading"> | "missing" | "unknown";
export type PluginCell = "on" | "off" | "missing" | "unknown";
export interface CompareRow<Cell extends string> {
  id: string; label: string;
  /** In the order of the hosts given. */
  cells: Cell[];
  differs: boolean;
}
export interface CompareSection<Cell extends string> {
  rows: CompareRow<Cell>[];
  /** How many hosts could be read for this section: below two there is nothing to compare. */
  known: number;
}

function section<Item extends { id: string }, Cell extends string>(lists: readonly (Item[] | null)[], cell: (item: Item) => Cell, label: (item: Item) => string): CompareSection<Cell | "missing" | "unknown"> {
  const labels = new Map<string, string>();
  const maps = lists.map(list => list && new Map(list.map(item => { if (!labels.has(item.id)) labels.set(item.id, label(item)); return [item.id, cell(item)] as const; })));
  const rows = [...labels].map(([id, name]) => {
    const cells = maps.map((map): Cell | "missing" | "unknown" => map ? map.get(id) ?? "missing" : "unknown");
    return { id, label: name, cells, differs: new Set(cells.filter(value => value !== "unknown")).size > 1 };
  });
  rows.sort((a, b) => Number(b.differs) - Number(a.differs) || a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
  return { rows, known: lists.filter(Boolean).length };
}

const valueOf = <Value,>(part: Part<Value> | undefined): Value | null => part?.state === "ready" ? part.value : null;

/**
 * Providers and plugins across `hosts` (server ids, in the order shown). A host with no inventory, or whose read is under way
 * or failed, is `unknown` in every row; so is a provider a host is still checking.
 */
export function compareHosts(hosts: readonly string[], inventories: ReadonlyMap<string, HostInventory>): { providers: CompareSection<ProviderCell>; plugins: CompareSection<PluginCell> } {
  const providers = section<HostProvider, Exclude<ProviderState, "loading"> | "unknown">(hosts.map(id => valueOf(inventories.get(id)?.providers)),
    item => item.state === "loading" ? "unknown" : item.state, item => item.label);
  const plugins = section<HostPlugin, "on" | "off">(hosts.map(id => valueOf(inventories.get(id)?.plugins)), item => item.on ? "on" : "off", item => item.id);
  return { providers, plugins };
}

/** A row read as a list: each value with the positions of the hosts that have it, what is absent first and unknown last. */
export function groupCells<Cell extends string>(cells: readonly Cell[], order: readonly Cell[]): Array<{ cell: Cell; hosts: number[] }> {
  return order.flatMap(cell => {
    const hosts = cells.flatMap((value, index) => value === cell ? [index] : []);
    return hosts.length ? [{ cell, hosts }] : [];
  });
}
