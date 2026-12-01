import { needsAttention, type AttentionOptions } from "./dashboard-model";
import { compareAgents, type AgentRecord } from "./model";

/**
 * 所有主机 (issue #37): what needs you and what runs on every host this app is connected to, one list with each row's host.
 * This host's rows are the board's own; another host's rows are what Paseo itself reports there (its agent list, read
 * through the app's connection), so they carry no snoozes, replies awaiting you, stops or notes of that host's observatory.
 */

/** The app's connection to a host (`useHosts()` status). */
export type HostStatus = "idle" | "connecting" | "online" | "offline" | "error";
/** What a host's chip says: its sessions are shown, being read, could not be read, or the app is not connected to it. */
export type HostPhase = "ready" | "loading" | "failed" | "connecting" | "offline" | "error";
export type HostGroup = "attention" | "running";

export interface HostInput { readonly serverId: string; readonly label: string; readonly status?: HostStatus }
/** One host's agent list as read; `error`: the latest read failed (rows of an earlier read stay). */
export interface HostRead { agents: readonly AgentRecord[]; loading: boolean; error: string | null; truncated: boolean }
/** Another host's read, or why its API could not be borrowed (`failure`). No entry yet: it is being set up. */
export interface RemoteHost { read: HostRead | null; failure: string | null }
export interface HostRow { key: string; hostId: string; hostLabel: string; local: boolean; agent: AgentRecord; group: HostGroup }
export interface HostCard {
  serverId: string; label: string; local: boolean; status: HostStatus; phase: HostPhase;
  attention: number; running: number; truncated: boolean; error: string | null;
}
export interface AllHosts { hosts: HostCard[]; rows: HostRow[]; attention: number; running: number }

/** A row's identity: the same agent id on two hosts is two rows. */
export const rowKey = (hostId: string, agentId: string): string => JSON.stringify([hostId, agentId]);

/** Hosts other than this one that the app has added, connected or not: 所有主机 is offered only when there is one. */
export function otherHosts(hosts: readonly HostInput[], selfId: string): number {
  return new Set(hosts.filter(entry => entry.serverId !== selfId).map(entry => entry.serverId)).size;
}

/** The hosts whose agent lists are read: every other host the app is connected to now. */
export function remoteHostIds(hosts: readonly HostInput[], selfId: string): string[] {
  return [...new Set(hosts.filter(entry => entry.serverId !== selfId && (entry.status ?? "online") === "online").map(entry => entry.serverId))];
}

function phaseOf(status: HostStatus, read: HostRead | null, failure: string | null): HostPhase {
  if (status === "offline" || status === "error") return status;
  if (status !== "online") return "connecting";
  if (failure) return "failed";
  if (!read || read.loading && !read.agents.length) return "loading";
  return read.error ? "failed" : "ready";
}

/**
 * The hosts (this one first, then the app's order) and the rows of every connected host: 需要处理 first, then 执行中, each by
 * urgency and latest activity. A host the app is not connected to shows its state and no rows. This host's 需要处理 is the
 * board's own rule (`local.attention`, snoozes included); another host's is `needsAttention` without snoozes: a pending
 * approval, question or plan, an error not seen yet, or an unread result (a subagent's only with `childCompletions`).
 */
export function buildAllHosts(input: {
  self: { serverId: string; label: string };
  hosts: readonly HostInput[];
  local: HostRead & { attention: (agent: AgentRecord) => boolean };
  remote: ReadonlyMap<string, RemoteHost>;
  options: AttentionOptions;
}): AllHosts {
  const listed = new Map<string, HostInput>();
  for (const entry of input.hosts) if (!listed.has(entry.serverId)) listed.set(entry.serverId, entry);
  const own = listed.get(input.self.serverId);
  const order: HostInput[] = [{ serverId: input.self.serverId, label: own?.label || input.self.label, status: own?.status ?? "online" },
    ...[...listed.values()].filter(entry => entry.serverId !== input.self.serverId)];
  const hosts: HostCard[] = [], rows: HostRow[] = [], seen = new Set<string>(), position = new Map<string, number>();
  // Hosts the app names alike (two daemons on one machine both take its hostname) are told apart by their server id.
  const named = new Map<string, number>();
  order.forEach(entry => { const name = entry.label || entry.serverId; named.set(name, (named.get(name) ?? 0) + 1); });
  let attention = 0, running = 0;
  order.forEach((entry, index) => {
    const local = entry.serverId === input.self.serverId, status = entry.status ?? "online";
    const remote = local ? null : input.remote.get(entry.serverId) ?? null;
    const read = local ? input.local : remote?.read ?? null, failure = remote?.failure ?? null;
    const name = entry.label || entry.serverId, label = !local && named.get(name)! > 1 ? `${name} · ${entry.serverId}` : name;
    position.set(entry.serverId, index);
    const card: HostCard = { serverId: entry.serverId, label, local, status, phase: phaseOf(status, read, failure), attention: 0, running: 0,
      truncated: status === "online" && !!read?.truncated, error: failure ?? read?.error ?? null };
    hosts.push(card);
    if (status !== "online" || !read) return;
    read.agents.forEach(agent => {
      if (agent.archivedAt || agent.labels["observatory.role"] === "insight") return;
      const needs = local ? input.local.attention(agent) : needsAttention(agent, false, input.options);
      if (!needs && agent.status !== "running" && agent.status !== "initializing") return;
      const key = rowKey(entry.serverId, agent.id);
      if (seen.has(key)) return;
      seen.add(key);
      rows.push({ key, hostId: entry.serverId, hostLabel: label, local, agent, group: needs ? "attention" : "running" });
      if (needs) card.attention++; else card.running++;
    });
    attention += card.attention; running += card.running;
  });
  rows.sort((a, b) => (a.group === b.group ? 0 : a.group === "attention" ? -1 : 1) || compareAgents(a.agent, b.agent)
    || position.get(a.hostId)! - position.get(b.hostId)! || a.key.localeCompare(b.key));
  return { hosts, rows, attention, running };
}

/** Where a row opens: this host's own detail on the board, or the session in Paseo on the row's own host. Never another host. */
export type RowTarget = { kind: "detail"; agentId: string } | { kind: "host"; serverId: string; agentId: string };
export function rowTarget(row: Pick<HostRow, "local" | "hostId" | "agent">): RowTarget {
  return row.local ? { kind: "detail", agentId: row.agent.id } : { kind: "host", serverId: row.hostId, agentId: row.agent.id };
}
