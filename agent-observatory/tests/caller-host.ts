import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PaseoApi } from "../server/paseo-types";

type Handler = (input: never, context: { paseo: PaseoApi; account?: { permissions: readonly string[] } }) => unknown;
type Api = Record<string, unknown>;

/**
 * `api` as the client of one RPC on Paseo 0.23: after `close()` every request fails, those in flight included. It cannot read the
 * sessions in `hidden`, as the client of a caller limited to other projects. `used` lists the requests that reached `api`.
 */
export function callerClient(api: object, hidden: readonly string[] = []) {
  const used: string[] = [];
  let closed = false, end!: (error: Error) => void;
  const ended = new Promise<never>((_, reject) => { end = reject; });
  ended.catch(() => {});
  const wrap = (value: object, path: string): object => new Proxy(value, { get(target, key) {
    const inner = (target as Api)[key as string], name = path ? `${path}.${String(key)}` : String(key);
    if (typeof inner === "object" && inner) return wrap(inner, name);
    if (typeof inner !== "function") return inner;
    return (...args: unknown[]) => {
      if (key === "ref") return wrap((inner as (...args: unknown[]) => object).apply(target, args), `${name}(${args[0]})`);
      if (closed) return Promise.reject(new Error("Daemon client closed"));
      const session = hidden.find(id => name.includes(`agents.ref(${id})`));
      if (session) return Promise.reject(new Error(`Agent ${session} is outside session scope`));
      used.push(name);
      return Promise.race([Promise.resolve((inner as (...args: unknown[]) => unknown).apply(target, args)), ended]);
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
  const call = async <T = unknown>(contract: { name: string }, input: unknown, api: object, options: { hidden?: readonly string[]; used?: string[]; permissions?: readonly string[] } = {}): Promise<T> => {
    const handler = handlers.get(contract.name)!;
    if (!own) return await handler(input as never, { paseo: api as PaseoApi }) as T;
    const caller = callerClient(api, options.hidden);
    const account = { permissions: options.permissions ?? ["daemon.manage", "workspace.read", "workspace.write"] };
    try { return await handler(input as never, { paseo: caller.paseo, account }) as T; }
    finally { caller.close(); options.used?.push(...caller.used); }
  };
  return { server, hooks, call };
}
