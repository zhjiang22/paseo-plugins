import type { PluginRpcContract, RpcOutput } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { input as ZodInput } from "zod";
import contribute from "../index.server";

type Agent = { id: string; provider: string; status: string; archivedAt: string | null; activeTurn: unknown; pendingPermissions: unknown[]; lastUserMessageAt: string | null };
type Project = { projectId: string; projectDisplayName: string; projectRootPath: string; projectKind: string };
type Sent = { by: string; agentId: string; text: string; attachments?: { text: string }[] };

/** A daemon with Agents and projects, and what reached it. `by` names the client a request came from. */
export function fakeDaemon(agents: string[], projects: string[]) {
  const daemon = {
    agents: new Map(agents.map((id): [string, Agent] => [id, { id, provider: "example", status: "idle", archivedAt: null, activeTurn: null, pendingPermissions: [], lastUserMessageAt: null }])),
    projects: projects.map((id): Project => ({ projectId: id, projectDisplayName: `Name of ${id}`, projectRootPath: `/repo/${id}`, projectKind: "git" })),
    sent: [] as Sent[], created: [] as { by: string; projectId: string }[], watching: [] as string[],
    /**
     * A client of this daemon. One of a Paseo 0.23 caller may be limited: it is refused what `hidden` names (Agents, projects, folders),
     * and lists leave it out. Once closed, it fails every request, the ones in flight too, and its subscriptions fall silent.
     */
    client(by: string, hidden: readonly string[] = []) {
      const used: string[] = [], over = () => new Error("Caller-scoped context.paseo cannot be used after its handler returned");
      let closed = false, end!: (error: Error) => void;
      const ended = new Promise<never>((_, reject) => { end = reject; });
      ended.catch(() => {});
      const request = <T>(name: string, target: string | null, run: () => T): Promise<T> => {
        if (closed) return Promise.reject(over());
        if (target !== null && hidden.includes(target)) return Promise.reject(new Error(`${target} is outside session scope`));
        used.push(name);
        return Promise.race([new Promise<void>(resolve => setImmediate(resolve)).then(run), ended]);
      };
      const deliver = (agentId: string, text: string, options: { attachments?: { text: string }[] }) => { daemon.sent.push({ by, agentId, text, ...(options.attachments ? { attachments: options.attachments } : {}) }); };
      const paseo = {
        agents: {
          list: () => request("agents.list", null, () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } })),
          ref: (id: string) => ({
            refresh: () => request("agents.refresh", id, () => daemon.agents.has(id) ? { agent: { ...daemon.agents.get(id)! } } : null),
            send: (text: string, options: { attachments?: { text: string }[] }) => request("agents.send", id, () => deliver(id, text, options)),
            timeline: { refetch: () => request("agents.timeline", id, () => ({ entries: [], hasOlder: false })) },
          }),
        },
        projects: {
          list: () => request("projects.list", null, () => ({ projects: daemon.projects.filter(project => !hidden.includes(project.projectId)) })),
          subscribe: () => { daemon.watching.push(by); return () => {}; },
        },
        providers: { snapshot: () => request("providers.snapshot", null, () => ({ entries: [{ provider: "example", status: "ready", models: [{ id: "m1", label: "M1" }], modes: [] }] })) },
        config: { get: () => request("config.get", null, () => ({ config: { agentProfiles: [] } })) },
        terminals: { list: ({ cwd }: { cwd: string }) => request("terminals.list", cwd, () => ({ entries: [] })) },
        workspaces: {
          list: () => request("workspaces.list", null, () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } })),
          create: ({ source }: { source: { projectId: string } }) => request("workspaces.create", source.projectId, () => {
            daemon.created.push({ by, projectId: source.projectId });
            return { id: "workspace-1", agents: { create: () => request("agents.create", null, () => ({ id: "launched", send: (text: string, options: { attachments?: { text: string }[] }) => request("agents.send", null, () => deliver("launched", text, options)) })) } };
          }),
        },
      };
      return { paseo, used, close() { closed = true; end(over()); } };
    },
  };
  return daemon;
}

export type Caller = { hidden?: readonly string[]; permissions?: readonly string[]; used?: string[] };

/**
 * The plugin's server entry on a host. `scoped` is Paseo 0.23: `server.paseo` is the plugin's own client and stays open, while each
 * call gets one of its caller's, closed when the handler returns. Otherwise an older host, with one client for everything.
 */
export function pluginOn(daemon: ReturnType<typeof fakeDaemon>, scoped: boolean) {
  const handlers = new Map<string, (input: unknown, context: unknown) => unknown>(), own = daemon.client("plugin");
  const server = {
    ...(scoped ? { paseo: own.paseo } : {}),
    handle: (contract: PluginRpcContract, handler: never) => { handlers.set(contract.name, handler); }, on() {}, before() {}, registerProvider() {},
    registerSettings: () => ({ read: async () => ({ status: "missing" }), subscribe: () => () => {} }),
  };
  const stop = contribute(server as unknown as PluginServerContext) as () => Promise<void>;
  const call = async <C extends PluginRpcContract>(contract: C, input: ZodInput<C["input"]>, caller: Caller = {}): Promise<RpcOutput<C>> => {
    const client = scoped ? daemon.client("caller", caller.hidden) : own;
    const context = { paseo: client.paseo, ...(scoped ? { account: { permissions: caller.permissions ?? ["daemon.manage", "workspace.read", "workspace.write", "workspace.manage"] } } : {}) };
    try { return await contract.output.parseAsync(await handlers.get(contract.name)!(await contract.input.parseAsync(input), context)) as RpcOutput<C>; }
    finally { if (scoped) { client.close(); caller.used?.push(...client.used); } }
  };
  return { call, stop };
}
