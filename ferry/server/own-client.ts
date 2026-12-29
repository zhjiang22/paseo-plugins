// Which client a move or a retry runs on. Both can outlast the RPC that asked for them, and from Paseo 0.23 that RPC's
// `paseo` is the caller's own: it closes when the handler returns, and when the host gives up on the RPC after 30 s.
// `server.paseo` is the plugin's and stays open. Older hosts have one client for everything and no limited callers.
//
// The plugin's client sees and may do everything, and the host asks nothing of the caller when it is used. So before
// anything is stopped, written or created, the caller's client is asked what the caller may see and where they may
// work, and the move goes on without what it was refused.

import { LABEL_CHAIN } from "../shared/plugin-id";
import type { FerryContext } from "./context";
import type { ImportAgentRequest } from "./daemon-link";
import { activeAgents } from "./move";
import { nativeAvailable } from "./plan";
import type { AgentRefLike, Note, PaseoLike } from "./types";

/** With the 20 s after which `start` answers, this stays inside the host's 30 s for an RPC. */
const ASK_MS = 8000;
/** The list of agents grows with the host (about 1 s for 2,000): what it has not named by then is not reused, no more. */
const LIST_MS = 3000;
/** What the host asks for the requests a move makes. A new agent in an existing workspace needs no `workspace.manage`. */
const MOVE_NEEDS = ["daemon.read", "workspace.read", "workspace.write"];
const RETRY_NEEDS = ["workspace.read", "workspace.write"];
/** The host checks the caller before it runs a request: one that failed with these was allowed (no terminals there, say). */
const FAILED_LATER = new Set<unknown>(["handler_error", "terminal_worker_incompatible"]);

/** What a caller's client has besides `PaseoLike` on the hosts where it is asked. */
interface CallerPaseo extends PaseoLike {
  workspaces: { ref(id: string): ReturnType<PaseoLike["workspaces"]["ref"]> & { refresh(): Promise<{ workspaceDirectory?: string | null } | null> } };
  terminals: { list(options: { cwd: string; workspaceId?: string }): Promise<unknown> };
}

export type Granted = { status: "ok"; paseo: PaseoLike } | Refused;
interface Refused {
  status: "refused";
  reason: Note;
}

const ok = (paseo: PaseoLike): Granted => ({ status: "ok", paseo });
const refused = (reason: Note): Refused => ({ status: "refused", reason });
const unreadable = (error: unknown): Note => ({ code: "errors.agentUnreadable", params: { error: error instanceof Error ? error.message : String(error) } });

/** The plugin's own client; undefined before Paseo 0.23 (and in the SDK types this package builds against). */
export function ownClient(server: object): PaseoLike | undefined {
  return (server as { paseo?: PaseoLike }).paseo;
}

/** The refusal when the account behind an RPC lacks some of `needed`. */
function lacks(context: object, needed: readonly string[]): Refused | null {
  const held = (context as { account?: { permissions?: readonly string[] } }).account?.permissions ?? [];
  const missing = needed.filter((permission) => !held.includes(permission));
  return missing.length ? refused({ code: "errors.lacksPermission", params: { permissions: missing.join(", ") } }) : null;
}

/** What a request on the caller's client came to; `denied` when the host did not let it through (`outside` says so) or did not answer. */
async function ask<T>(request: Promise<T>, outside: string): Promise<{ value: T | null; denied: Refused | null }> {
  try {
    return { value: await request, denied: null };
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (FAILED_LATER.has(code)) return { value: null, denied: null };
    return { value: null, denied: refused(code === "access_denied" ? { code: outside } : unreadable(error)) };
  }
}

/** What `work` comes to, or `late` when it takes longer than `ms`. */
async function within<T>(ms: number, work: Promise<T>, late: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<T>((resolve) => (timer = setTimeout(() => resolve(late), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** The outcome of the checks; when they fail or take too long, nothing is known to be the caller's. */
const checked = (checks: () => Promise<Granted>) =>
  within<Granted>(
    ASK_MS,
    checks().catch((error: unknown) => refused(unreadable(error))),
    refused(unreadable("Paseo did not answer in time")),
  );

/** The plugin's client without the agents in `hidden`, with lists cut to `listed` and imports to those `mayImport` lets through. */
function without(own: PaseoLike, hidden: ReadonlySet<string>, listed: ReadonlySet<string>, mayImport: (request: ImportAgentRequest) => boolean): PaseoLike {
  const refuse = () => Promise.reject(new Error("outside session scope"));
  const nothing: AgentRefLike = { refresh: refuse, archive: refuse, send: refuse, timeline: { refetch: refuse, append: refuse }, cancel: refuse, applyConfig: refuse, update: refuse };
  return {
    agents: {
      ref: (id) => (hidden.has(id) ? nothing : own.agents.ref(id)),
      create: (options) => own.agents.create(options),
      ...(own.agents.import ? { import: (request) => (mayImport(request) ? own.agents.import!(request) : refuse()) } : {}),
      async list(options) {
        const page = await own.agents.list(options);
        return { ...page, entries: page.entries.filter(({ agent }) => listed.has(agent.id)) };
      },
    },
    workspaces: own.workspaces,
    providers: own.providers,
    config: own.config,
  };
}

/**
 * The client a move from `agentId` runs on for this caller. They need the permissions its requests need (a stop and an
 * import need none besides), their own client has to read the source, and they have to be allowed to start an agent
 * where the new one goes. Earlier agents of the conversation they cannot see, and agents elsewhere that hold its
 * session, take no part and are not named.
 */
export async function movingClient(own: PaseoLike | undefined, context: { paseo: unknown }, ctx: FerryContext, agentId: string): Promise<Granted> {
  const caller = context.paseo as CallerPaseo;
  if (!own) return ok(caller);
  const lacking = lacks(context, MOVE_NEEDS);
  if (lacking) return lacking;
  return checked(async () => {
    const read = await ask(caller.agents.ref(agentId).refresh(), "errors.agentOutside");
    if (read.denied) return read.denied;
    const source = read.value?.agent ?? (await ctx.readStoredAgent(agentId).catch(() => null));
    // Gone: the move says so before it does anything.
    if (!source) return ok(own);

    // The host has no question for "may I start an agent here", but it checks this one, which changes nothing, the same
    // way: by workspace and by folder.
    const workspaceId = source.workspaceId ?? undefined;
    const workspace = workspaceId ? await ask(caller.workspaces.ref(workspaceId).refresh(), "errors.placeOutside") : null;
    const place = await ask(caller.terminals.list({ cwd: workspace?.value?.workspaceDirectory ?? source.cwd, ...(workspaceId ? { workspaceId } : {}) }), "errors.placeOutside");
    if (place.denied) return place.denied;

    await ctx.store.ready();
    const chainId = ctx.store.chainOf(source.id) ?? source.labels?.[LABEL_CHAIN] ?? null;
    const chain = chainId ? await ctx.store.read(chainId).catch(() => null) : null;
    const hidden = new Set<string>();
    const earlier = [...new Set(chain?.visits.map((visit) => visit.agentId))].map(async (id) => {
      if (id !== source.id && (await ask(caller.agents.ref(id).refresh(), "errors.agentOutside")).denied) hidden.add(id);
    });
    // Only native continuation looks for an agent that is not in the chain.
    const listed = new Set<string>();
    const list = async () => {
      if (!(await ctx.settings()).native || !(await nativeAvailable(own, ctx))) return;
      for await (const agent of activeAgents(caller)) listed.add(agent.id);
    };
    await Promise.all([within(LIST_MS, list().catch(() => undefined), undefined), ...earlier]);
    // The host does not ask whose session an import names. One that only hidden agents held would bring over what was
    // said there, and on a hidden agent's own provider the import would bring back that agent.
    const mayImport = ({ providerId, providerHandleId: session }: ImportAgentRequest) => {
      const holders = chain?.visits.filter((visit) => visit.sessionId === session) ?? [];
      const theirs = holders.filter((visit) => hidden.has(visit.agentId));
      const seen = session === source.persistence?.sessionId || theirs.length < holders.length;
      return seen && !theirs.some((visit) => visit.provider === providerId);
    };
    return ok(without(own, hidden, listed, mayImport));
  });
}

/** The client a retry runs on for this caller: they may send messages, and their own client can read the agent it goes to. */
export async function retryingClient(own: PaseoLike | undefined, context: { paseo: unknown }, ctx: FerryContext, input: { chainId: string; deliveryId: string }): Promise<Granted> {
  const caller = context.paseo as PaseoLike;
  if (!own) return ok(caller);
  const lacking = lacks(context, RETRY_NEEDS);
  if (lacking) return lacking;
  return checked(async () => {
    const chain = await ctx.store.read(input.chainId).catch(() => null);
    const target = chain?.deliveries.find((delivery) => delivery.id === input.deliveryId)?.targetAgentId;
    // Not on record: the retry says so.
    if (target === undefined) return ok(own);
    return (await ask(caller.agents.ref(target).refresh(), "errors.agentOutside")).denied ?? ok(own);
  });
}
