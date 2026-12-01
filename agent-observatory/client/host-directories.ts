import type { ObservatoryState } from "../shared/directory-store";
import type { HostRead, RemoteHost } from "../shared/all-hosts";

/** What 所有主机 needs of a directory (shared/directory-store.ts). */
export interface HostDirectory { getSnapshot(): ObservatoryState; subscribe(listener: () => void): () => void; refresh(): Promise<void> }
export interface HostDirectoriesDeps {
  /** The host's API over the app's connection (`getPaseoClient`); throws while it cannot be borrowed. */
  client(serverId: string): object;
  /** Keeps a shared directory of that API running (`retainDirectory(api, false, false, "live")`) until `release`. */
  retain(api: object): { directory: HostDirectory; release(): void };
}
export interface HostDirectories {
  getSnapshot(): ReadonlyMap<string, RemoteHost>;
  subscribe(listener: () => void): () => void;
  /**
   * Directories for exactly these hosts; the others are released. A host whose API changed (Paseo switched its connection, or
   * released the old API) gets a directory on the new one; a host whose API cannot be borrowed is recorded with the reason.
   */
  sync(serverIds: readonly string[]): void;
  refresh(): Promise<void>;
  dispose(): void;
}
interface Entry { api: object | null; directory: HostDirectory | null; release: (() => void) | null; detach: (() => void) | null; failure: string | null }

const readOf = (state: ObservatoryState): HostRead => ({ agents: state.agents, loading: state.loading, error: state.error, truncated: state.truncated });
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Other hosts' agent lists for 所有主机: one shared directory per host connection, read only while someone syncs it. */
export function createHostDirectories(deps: HostDirectoriesDeps): HostDirectories {
  const entries = new Map<string, Entry>(), listeners = new Set<() => void>();
  let snapshot: ReadonlyMap<string, RemoteHost> = new Map(), disposed = false;
  function publish() {
    const next = new Map<string, RemoteHost>();
    entries.forEach((entry, serverId) => { next.set(serverId, { read: entry.directory ? readOf(entry.directory.getSnapshot()) : null, failure: entry.failure }); });
    snapshot = next;
    listeners.forEach(listener => listener());
  }
  /** Whether the host had a directory or a recorded failure. */
  function drop(serverId: string): boolean {
    const entry = entries.get(serverId);
    if (!entry) return false;
    entries.delete(serverId);
    entry.detach?.(); entry.release?.();
    return true;
  }
  /** Whether the host's entry changed: a new API, a failure, or a failure that cleared. */
  function attach(serverId: string): boolean {
    let api: object;
    try { api = deps.client(serverId); }
    catch (error) {
      const failure = message(error), entry = entries.get(serverId);
      if (entry?.api === null && entry.failure === failure) return false;
      drop(serverId);
      entries.set(serverId, { api: null, directory: null, release: null, detach: null, failure });
      return true;
    }
    if (entries.get(serverId)?.api === api) return false;
    drop(serverId);
    const { directory, release } = deps.retain(api);
    entries.set(serverId, { api, directory, release, detach: directory.subscribe(publish), failure: null });
    return true;
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    sync(serverIds) {
      if (disposed) return;
      const wanted = new Set(serverIds);
      let changed = false;
      [...entries.keys()].forEach(serverId => { if (!wanted.has(serverId) && drop(serverId)) changed = true; });
      wanted.forEach(serverId => { if (attach(serverId)) changed = true; });
      if (changed) publish();
    },
    refresh: () => Promise.all([...entries.values()].map(entry => entry.directory?.refresh())).then(() => undefined),
    dispose() { disposed = true; [...entries.keys()].forEach(drop); publish(); listeners.clear(); },
  };
}
