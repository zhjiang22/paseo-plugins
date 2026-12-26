import { readPlugins, readProviders, readUsage, type HostInventory, type Part } from "../shared/host-compare";

/** What 对比 asks of a host's API: three reads, nothing else. */
export interface InventoryApi {
  providers: { snapshot(): Promise<unknown>; listUsage(): Promise<unknown> };
  config: { get(): Promise<unknown> };
}
export interface HostInventoriesDeps {
  /** The host's API over the app's connection; throws while it cannot be borrowed. */
  client(serverId: string): InventoryApi;
  /** Runs `task` once after `ms`; returns how to cancel it. */
  later?(task: () => void, ms: number): () => void;
}
export interface HostInventories {
  getSnapshot(): ReadonlyMap<string, HostInventory>;
  subscribe(listener: () => void): () => void;
  /**
   * Inventories for exactly these hosts; the others are forgotten. A host is read when it is added and when its API changed or
   * could not be borrowed before. Also releases everything with `[]`: a late answer is then ignored.
   */
  sync(serverIds: readonly string[]): void;
  /** Reads every host again, keeping what is shown until the new answer. */
  refresh(): void;
}

/** A host lists a provider as `loading` while it checks it: read again, a few times. */
export const CHECK_AGAIN_MS = 4_000;
export const CHECKS = 5;

interface Entry { api: InventoryApi | null; value: HostInventory; cancel: (() => void) | null; checks: number; asked: Partial<Record<keyof HostInventory, number>> }
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const loading = { state: "loading" } as const;

export function createHostInventories(deps: HostInventoriesDeps): HostInventories {
  const later = deps.later ?? ((task, ms) => { const timer = setTimeout(task, ms); return () => clearTimeout(timer); });
  const entries = new Map<string, Entry>(), listeners = new Set<() => void>();
  let snapshot: ReadonlyMap<string, HostInventory> = new Map();
  function publish() {
    snapshot = new Map([...entries].map(([serverId, entry]) => [serverId, entry.value]));
    listeners.forEach(listener => listener());
  }
  async function part<Value>(serverId: string, entry: Entry, key: keyof HostInventory, read: () => Promise<Value>): Promise<boolean> {
    const turn = entry.asked[key] = (entry.asked[key] ?? 0) + 1;
    let next: Part<Value>;
    try { next = { state: "ready", value: await read() }; }
    catch (error) { next = { state: "failed", error: message(error) }; }
    // The host left, its API was replaced or a later read was started while this was on its way.
    if (entries.get(serverId) !== entry || entry.asked[key] !== turn) return false;
    entry.value = { ...entry.value, [key]: next };
    publish();
    return true;
  }
  async function providers(serverId: string, entry: Entry) {
    const api = entry.api!;
    entry.cancel?.(); entry.cancel = null;
    if (!await part(serverId, entry, "providers", async () => readProviders(await api.providers.snapshot()))) return;
    const read = entry.value.providers;
    if (entry.cancel || entry.checks >= CHECKS || read.state !== "ready" || !read.value.some(item => item.state === "loading")) return;
    entry.checks++;
    entry.cancel = later(() => { entry.cancel = null; void providers(serverId, entry); }, CHECK_AGAIN_MS);
  }
  function readAll(serverId: string, entry: Entry) {
    const api = entry.api!;
    entry.checks = 0;
    void providers(serverId, entry);
    void part(serverId, entry, "plugins", async () => readPlugins(await api.config.get()));
    void part(serverId, entry, "usage", async () => readUsage(await api.providers.listUsage()));
  }
  function drop(serverId: string) {
    entries.get(serverId)?.cancel?.();
    return entries.delete(serverId);
  }
  /** Whether the host's entry changed. */
  function attach(serverId: string): boolean {
    const known = entries.get(serverId);
    let api: InventoryApi;
    try { api = deps.client(serverId); }
    catch (error) {
      const failed = { state: "failed", error: message(error) } as const;
      if (known && !known.api && known.value.plugins.state === "failed" && known.value.plugins.error === failed.error) return false;
      drop(serverId);
      entries.set(serverId, { api: null, value: { providers: failed, plugins: failed, usage: failed }, cancel: null, checks: 0, asked: {} });
      return true;
    }
    if (known?.api === api) return false;
    drop(serverId);
    const entry: Entry = { api, value: { providers: loading, plugins: loading, usage: loading }, cancel: null, checks: 0, asked: {} };
    entries.set(serverId, entry);
    readAll(serverId, entry);
    return true;
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    sync(serverIds) {
      const wanted = new Set(serverIds);
      let changed = false;
      [...entries.keys()].forEach(serverId => { if (!wanted.has(serverId) && drop(serverId)) changed = true; });
      wanted.forEach(serverId => { if (attach(serverId)) changed = true; });
      if (changed) publish();
    },
    refresh() {
      [...entries].forEach(([serverId, entry]) => { if (entry.api) readAll(serverId, entry); });
    },
  };
}
