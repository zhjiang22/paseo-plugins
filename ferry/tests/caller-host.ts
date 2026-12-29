// The plugin's server entry on a pretend host, for what depends on whose client a request runs on. From Paseo 0.23
// `server.paseo` is the plugin's own client and stays open, while each call gets one of its caller's: closed when the
// handler returns or the host gives up on the RPC, and refused what the caller may not see. Both can import and stop. An
// older host has one client for everything, without those two.

import type { PluginRpcContract, RpcOutput } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { input as ZodInput } from "zod";
import contribute from "../index.server";
import type { ImportAgentRequest } from "../server/daemon-link";
import type { AgentListOptions, CreateOptions, PaseoLike, PluginRow, TextAttachment } from "../server/types";
import { createLink, type Fake } from "./harness";

export interface Caller {
  /** Agents, workspaces and folders the host refuses this caller; lists leave them out. */
  hidden?: readonly string[];
  permissions?: readonly string[];
  /** Filled with the requests made on the caller's client. */
  used?: string[];
  /** The host gives up on the RPC (30 s there) once this settles, and closes the caller's client under the handler. */
  until?: Promise<unknown>;
}

const EVERYTHING = ["daemon.read", "daemon.manage", "workspace.read", "workspace.write", "workspace.manage"];

export function hostOf(fake: Fake, scoped: boolean) {
  /** `<client> <request> <target>`, for every request that changes something. */
  const changes: string[] = [];
  /** Requests of this name wait for the promise, as with a provider that is slow to start. */
  const slow = new Map<string, Promise<unknown>>();
  /** Requests of this name fail behind the host's check of the caller. */
  const broken = new Map<string, string>();
  const daemon = createLink(fake);

  function client(by: string, caller: Caller = {}) {
    const used: string[] = [];
    const hidden = new Set(caller.hidden ?? []);
    let closed = false;
    let end!: (error: Error) => void;
    const ended = new Promise<never>((_, reject) => (end = reject));
    ended.catch(() => undefined);
    const refusal = (message: string, code: string) => Object.assign(new Error(message), { code });
    // What was asked for goes on when the client closes; only its answer is lost.
    async function request<T>(name: string, targets: (string | null | undefined)[], run: () => T | Promise<T>, changing = false): Promise<T> {
      if (closed) throw new Error("Caller-scoped context.paseo cannot be used after its handler returned");
      used.push(name);
      const outside = targets.find((target) => target && hidden.has(target));
      if (outside) throw refusal(`${outside} is outside session scope`, "access_denied");
      const code = broken.get(name);
      if (code) throw refusal(`Request failed: ${name}`, code);
      if (changing) changes.push(`${by} ${name} ${targets[0]}`);
      return Promise.race([Promise.resolve(slow.get(name)).then(run), ended]);
    }
    const sees = (agent: { id: string; workspaceId?: string | null; cwd: string }) => ![agent.id, agent.workspaceId, agent.cwd].some((name) => name && hidden.has(name));
    const paseo = {
      agents: {
        ref(id: string) {
          const agent = fake.paseo.agents.ref(id);
          return {
            refresh: () => request("agents.refresh", [id], () => agent.refresh()),
            archive: () => request("agents.archive", [id], () => agent.archive(), true),
            send: (text: string, options?: { messageId?: string; attachments?: TextAttachment[] }) => request("agents.send", [id], () => agent.send(text, options), true),
            timeline: {
              refetch: (options: never) => request("timeline.refetch", [id], () => agent.timeline.refetch(options)),
              append: (row: PluginRow) => request("timeline.append", [id], () => agent.timeline.append(row)),
            },
            ...(scoped
              ? {
                  cancel: () => request("agents.cancel", [id], () => daemon.cancelAgent(id), true),
                  update: ({ title, labels }: { title?: string; labels?: Record<string, string> }) => request("agents.update", [id], () => daemon.updateAgent(id, { name: title, labels }), true),
                  applyConfig: ({ model, modeId, thinkingOptionId }: { model?: string | null; modeId?: string; thinkingOptionId?: string | null }) =>
                    request(
                      "agents.applyConfig",
                      [id],
                      async () => {
                        if (model !== undefined) await daemon.setAgentModel(id, model);
                        if (modeId !== undefined) await daemon.setAgentMode(id, modeId);
                        if (thinkingOptionId !== undefined) await daemon.setAgentThinkingOption(id, thinkingOptionId);
                      },
                      true,
                    ),
                }
              : {}),
          };
        },
        create: (options: CreateOptions & { cwd: string }) => request("agents.create", [options.cwd], () => fake.paseo.agents.create(options), true),
        ...(scoped
          ? {
              import: async (options: ImportAgentRequest) => {
                const agent = await request("agents.import", [options.workspaceId, options.cwd], () => daemon.importAgent(options), true);
                return { current: () => agent, refresh: async () => ({ agent }) };
              },
            }
          : {}),
        list: (options: AgentListOptions) =>
          request("agents.list", [], async () => {
            const page = await fake.paseo.agents.list(options);
            return { ...page, entries: page.entries.filter(({ agent }) => !agent.archivedAt && sees(agent)) };
          }),
      },
      workspaces: {
        ref: (id: string) => ({
          refresh: () => request("workspaces.refresh", [], () => (hidden.has(id) ? null : { workspaceDirectory: "/work/app" })),
          agents: { create: (options: CreateOptions) => request("agents.create", [id, "/work/app"], () => fake.paseo.workspaces.ref(id).agents.create(options), true) },
        }),
      },
      terminals: { list: (options: { cwd: string; workspaceId?: string }) => request("terminals.list", [options.workspaceId, options.cwd], () => ({ entries: [] })) },
      providers: { snapshot: () => request("providers.snapshot", [], () => fake.paseo.providers.snapshot()) },
      config: { get: () => request("config.get", [], () => fake.paseo.config.get()) },
    } satisfies PaseoLike & Record<string, unknown>;
    const close = () => {
      closed = true;
      end(new Error("Daemon client closed"));
    };
    return { paseo, used, close };
  }

  const own = client("plugin");
  const handlers = new Map<string, (input: unknown, context: unknown) => unknown>();
  const settings = { read: async () => ({ status: "ready", values: {} }), subscribe: () => () => undefined };
  const server = {
    ...(scoped ? { paseo: own.paseo } : {}),
    handle: (contract: PluginRpcContract, handler: (input: unknown, context: unknown) => unknown) => void handlers.set(contract.name, handler),
    registerSettings: () => settings,
    on: () => () => undefined,
    before: () => () => undefined,
  };
  const stop = contribute(server as unknown as PluginServerContext) as () => void;

  async function call<C extends PluginRpcContract>(contract: C, input: ZodInput<C["input"]>, caller: Caller = {}): Promise<RpcOutput<C>> {
    const theirs = scoped ? client("caller", caller) : own;
    const context = { paseo: theirs.paseo, ...(scoped ? { account: { permissions: caller.permissions ?? EVERYTHING } } : {}) };
    if (scoped) void caller.until?.then(theirs.close);
    try {
      return (await contract.output.parseAsync(await handlers.get(contract.name)!(await contract.input.parseAsync(input), context))) as RpcOutput<C>;
    } finally {
      caller.used?.push(...theirs.used);
      if (scoped) theirs.close();
    }
  }
  return { call, stop, changes, slow, broken, daemon };
}

/** A promise and the way to settle it. */
export function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
}
