import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "../server/paseo-types";

type Handler = (input: never, context: { paseo: PaseoApi; account?: { permissions: readonly string[] }; origin?: { sessionId?: string } }) => unknown;
type Api = Record<string, unknown>;

interface Observer { snapshot?(value: unknown): void; update?(message: unknown): void; error?(error: unknown): void }
interface Stream { subscribe(observer: Observer): () => void; release(): Promise<void> }

/**
 * `api` as the client of one RPC on Paseo 0.23: after `close()` every request fails, those in flight included, and its streams say
 * nothing more, not even that they ended. It cannot read the sessions (and schedules) in `hidden`, and lists leave them out, as for a
 * caller limited to other projects. The host then refuses it the root folder, unless `root`: its limit takes that in. `used` lists the
 * requests that reached `api`.
 */
export function callerClient(api: object, hidden: readonly string[] = [], root = !hidden.length) {
  const used: string[] = [];
  let closed = false, end!: (error: Error) => void;
  const ended = new Promise<never>((_, reject) => { end = reject; });
  ended.catch(() => {});
  const stream = (inner: Stream): Stream => ({ release: () => inner.release(), subscribe: observer => inner.subscribe({ snapshot: value => { if (!closed) observer.snapshot?.(value); },
    update: message => { if (!closed) observer.update?.(message); }, error: error => { if (!closed) observer.error?.(error); } }) });
  const cut = (result: unknown): unknown => {
    if (Array.isArray(result)) return result.filter(item => !hidden.includes((item as { id?: string } | null)?.id ?? ""));
    const page = result as { entries?: Array<{ agent?: { id: string } }>; subscription?: Stream } | null | undefined;
    if (!page || typeof page !== "object" || !Array.isArray(page.entries)) return result;
    return { ...page, entries: page.entries.filter(entry => !entry.agent || !hidden.includes(entry.agent.id)), ...(page.subscription ? { subscription: stream(page.subscription) } : {}) };
  };
  const wrap = (value: object, path: string): object => new Proxy(value, { get(target, key) {
    const inner = (target as Api)[key as string], name = path ? `${path}.${String(key)}` : String(key);
    if (typeof inner === "object" && inner) return wrap(inner, name);
    if (typeof inner !== "function") return inner;
    return (...args: unknown[]) => {
      if (key === "ref") return wrap((inner as (...args: unknown[]) => object).apply(target, args), `${name}(${args[0]})`);
      // The SDK hands out the stream itself, at once.
      if (key === "observeEvents") return stream((inner as (...args: unknown[]) => Stream).apply(target, args));
      if (closed) return Promise.reject(new Error("Daemon client closed"));
      const session = hidden.find(id => name.includes(`agents.ref(${id})`));
      if (session) return Promise.reject(new Error(`Agent ${session} is outside session scope`));
      if (name === "terminals.list" && !root) return Promise.reject(Object.assign(new Error("Path / is outside session scope"), { code: "access_denied" }));
      used.push(name);
      return Promise.race([Promise.resolve((inner as (...args: unknown[]) => unknown).apply(target, args)).then(cut), ended]);
    };
  } });
  return { paseo: wrap(api, "") as PaseoApi, used, close() { closed = true; end(new Error("Daemon client closed")); } };
}

/**
 * A plugin host. With `own` it is Paseo 0.23: `server.paseo` stays open, and each call gets a client of its own that is closed when
 * the handler returns. Without it, an older one, where every call gets the same client for good.
 */
export function pluginHost(own?: PaseoApi) {
  const handlers = new Map<string, Handler>(), hooks = new Map<string, Handler[]>();
  const server = { ...(own ? { paseo: own } : {}),
    handle: (contract: { name: string }, handler: Handler) => { handlers.set(contract.name, handler); },
    on: (name: string, handler: Handler) => { hooks.set(name, [...(hooks.get(name) ?? []), handler]); return () => {}; } } as unknown as PluginServerContext;
  /** One RPC of an app whose user reaches the daemon as `api`; `used`: what the handler asked of that client. */
  const call = async <T = unknown>(contract: { name: string }, input: unknown, api: object, options: { hidden?: readonly string[]; root?: boolean; used?: string[]; permissions?: readonly string[]; sessionId?: string } = {}): Promise<T> => {
    const handler = handlers.get(contract.name)!;
    if (!own) return await handler(input as never, { paseo: api as PaseoApi }) as T;
    const caller = callerClient(api, options.hidden, options.root);
    const account = { permissions: options.permissions ?? ["daemon.manage", "workspace.read", "workspace.write"] };
    try { return await handler(input as never, { paseo: caller.paseo, account, origin: { sessionId: options.sessionId } }) as T; }
    finally { caller.close(); options.used?.push(...caller.used); }
  };
  /** A call on `paseo` itself, for good: the plugin's own client, or an older host's. */
  const raw = async <T = unknown>(contract: { name: string }, input: unknown, paseo: PaseoApi): Promise<T> => await handlers.get(contract.name)!(input as never, { paseo }) as T;
  return { server, hooks, call, raw };
}

/**
 * A daemon's sessions as the SDK shows them: lists in pages, a live list and the event stream. `change` stores a session and tells the
 * live lists; `emit` sends an event.
 */
export function sessionsDaemon(...initial: Array<Record<string, unknown> & { id: string }>) {
  const agents = new Map(initial.map(agent => [agent.id, agent])), live = new Set<Observer>(), events = new Set<Observer>();
  const streamOf = (observers: Set<Observer>): Stream => { const mine = new Set<Observer>(); return { subscribe(observer) { mine.add(observer); observers.add(observer); observer.snapshot?.({ entries: [] }); return () => { observers.delete(observer); }; },
    async release() { for (const observer of mine) observers.delete(observer); } }; };
  const paseo = {
    agents: {
      async list(options: { subscribe?: unknown; filter?: { requiresAttention?: boolean; includeArchived?: boolean }; sort?: Array<{ key: string }>; page?: { limit?: number; cursor?: string } } = {}) {
        if (options.subscribe) return { entries: [], pageInfo: { nextCursor: null, hasMore: false }, subscription: streamOf(live) };
        const key = options.sort?.[0]?.key === "created_at" ? "createdAt" : "updatedAt", from = Number(options.page?.cursor ?? 0), limit = options.page?.limit ?? 200;
        const found = [...agents.values()].filter(agent => (!options.filter?.requiresAttention || agent.requiresAttention === true) && (options.filter?.includeArchived || !agent.archivedAt)).sort((a, b) => String(b[key] ?? "").localeCompare(String(a[key] ?? "")));
        const hasMore = found.length > from + limit;
        return { entries: found.slice(from, from + limit).map(agent => ({ agent })), pageInfo: { hasMore, nextCursor: hasMore ? String(from + limit) : null } };
      },
      ref: (id: string) => ({ refresh: async () => agents.has(id) ? { agent: agents.get(id) } : null, timeline: { refetch: async () => ({ rows: [] }) } }),
    },
    terminals: { list: async () => ({ entries: [] }) },
    workspaces: { ref: () => ({ refresh: async () => ({ labels: [], pinnedAt: null }) }) },
    observeEvents: () => streamOf(events),
  };
  return { paseo: paseo as unknown as PaseoApi, agents,
    change(agent: Record<string, unknown> & { id: string }) { agents.set(agent.id, agent); for (const observer of [...live]) observer.update?.({ type: "agent_update", payload: { kind: "upsert", agent } }); },
    emit(message: unknown) { for (const observer of [...events]) observer.update?.(message); } };
}
