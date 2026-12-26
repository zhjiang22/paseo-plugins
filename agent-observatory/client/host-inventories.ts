import { readProviders, readUsage, usageSwitchedOff, type HostInventory, type Part } from "../shared/host-compare";

/** What 配置 asks of a host's API: two reads, nothing else. Never the daemon config, which can hold provider keys (shared/profiles.ts). */
export interface InventoryApi {
  providers: { snapshot(): Promise<unknown>; listUsage(): Promise<unknown> };
}
export interface HostInventoriesDeps {
  /** The host's API as the app lends it now: another object once the app switched that connection. Throws while it cannot be borrowed. */
  client(serverId: string): InventoryApi;
  /** Runs `task` once after `ms`; returns how to cancel it. */
  later?(task: () => void, ms: number): () => void;
}
export interface HostInventories {
  getSnapshot(): ReadonlyMap<string, HostInventory>;
  subscribe(listener: () => void): () => void;
  /**
   * Inventories for exactly these hosts; the others are forgotten. A host is read when it is added and when its API changed. A part
   * that could not be read is read again by itself (RETRY_MS). Also releases everything with `[]`: a late answer is then ignored.
   */
  sync(serverIds: readonly string[]): void;
  /** Reads every host again, keeping what is shown until the new answer. */
  refresh(): void;
}

/** A host lists a provider as `loading` while it checks it: read again, a few times. */
export const CHECK_AGAIN_MS = 4_000;
export const CHECKS = 5;
/** A part that could not be read is read again after RETRY_MS, then after twice as long each time, up to RETRY_MAX_MS. */
export const RETRY_MS = 10_000, RETRY_MAX_MS = 5 * 60_000;

type Key = keyof HostInventory;
/** One part's reads: the latest one's number, how many failed in a row, and how to cancel the next. */
interface Reads { turn: number; failed: number; cancel: (() => void) | null }
interface Entry { api: InventoryApi | null; value: HostInventory; reads: Record<Key, Reads>; checks: number }
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const keys: readonly Key[] = ["providers", "usage"];
const ask = {
  providers: async (api: InventoryApi) => readProviders(await api.providers.snapshot()),
  usage: async (api: InventoryApi) => {
    try { return readUsage(await api.providers.listUsage()); }
    catch (error) { if (usageSwitchedOff(error)) return "off" as const; throw error; }
  },
};

export function createHostInventories(deps: HostInventoriesDeps): HostInventories {
  const later = deps.later ?? ((task, ms) => { const timer = setTimeout(task, ms); return () => clearTimeout(timer); });
  const entries = new Map<string, Entry>(), listeners = new Set<() => void>();
  let snapshot: ReadonlyMap<string, HostInventory> = new Map();
  function publish() {
    snapshot = new Map([...entries].map(([serverId, entry]) => [serverId, entry.value]));
    listeners.forEach(listener => listener());
  }
  async function read(serverId: string, entry: Entry, key: Key) {
    const reads = entry.reads[key], turn = ++reads.turn;
    reads.cancel?.(); reads.cancel = null;
    let next: Part<unknown>;
    try { next = { state: "ready", value: await ask[key](deps.client(serverId)) }; }
    catch (error) { next = { state: "failed", error: message(error) }; }
    // The host left or a later read was started while this was on its way.
    if (entries.get(serverId) !== entry || reads.turn !== turn) return;
    entry.value = { ...entry.value, [key]: next };
    const wait = pause(entry, key);
    if (wait !== null) reads.cancel = later(() => { if (!switched(serverId, entry)) void read(serverId, entry, key); else readAll(serverId, entry); }, wait);
    publish();
  }
  /** When a part just read is read again by itself: one that failed, or providers the host is still checking. Null: not at all. */
  function pause(entry: Entry, key: Key): number | null {
    const reads = entry.reads[key], { providers } = entry.value;
    if (entry.value[key].state === "failed") return Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** reads.failed++);
    reads.failed = 0;
    if (key !== "providers" || entry.checks >= CHECKS || providers.state !== "ready" || !providers.value.some(item => item.state === "loading")) return null;
    entry.checks++;
    return CHECK_AGAIN_MS;
  }
  function readAll(serverId: string, entry: Entry) {
    entry.checks = 0;
    keys.forEach(key => { entry.reads[key].failed = 0; void read(serverId, entry, key); });
  }
  /** Whether the app lends another API for this host than at the last look. While it lends none the reads fail and say why. */
  function switched(serverId: string, entry: Entry): boolean {
    const before = entry.api;
    try { entry.api = deps.client(serverId); } catch { return false; }
    return entry.api !== before;
  }
  function drop(serverId: string) {
    const entry = entries.get(serverId);
    if (entry) keys.forEach(key => entry.reads[key].cancel?.());
    return entries.delete(serverId);
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    sync(serverIds) {
      const wanted = new Set(serverIds);
      let changed = false;
      [...entries.keys()].forEach(serverId => { if (!wanted.has(serverId) && drop(serverId)) changed = true; });
      wanted.forEach(serverId => {
        const known = entries.get(serverId);
        if (known) { if (switched(serverId, known)) readAll(serverId, known); return; }
        const reads = (): Reads => ({ turn: 0, failed: 0, cancel: null });
        const entry: Entry = { api: null, value: { providers: { state: "loading" }, usage: { state: "loading" } }, reads: { providers: reads(), usage: reads() }, checks: 0 };
        entries.set(serverId, entry);
        switched(serverId, entry);
        readAll(serverId, entry);
        changed = true;
      });
      if (changed) publish();
    },
    refresh() {
      entries.forEach((entry, serverId) => { switched(serverId, entry); readAll(serverId, entry); });
    },
  };
}
