import * as host from "@getpaseo/plugin/client";
import { useMemo } from "react";
import type { HostStatus } from "../shared/all-hosts";

/** A host this app has added (Paseo 0.11 `useHosts`); `status` is the app's connection to it, absent on a stand-in that names none. */
export type HostSummary = { readonly serverId: string; readonly label: string; readonly status?: HostStatus };
const NONE: readonly HostSummary[] = [];
type HostModule = { useHosts?: unknown; getPaseoClient?: unknown };
// `useHosts` (Paseo 0.11+) lists the hosts this app has added; a host without it (the preview, a test) names none.
const useHostList: () => readonly HostSummary[] = typeof (host as HostModule).useHosts === "function"
  ? (host as unknown as { useHosts(): readonly HostSummary[] }).useHosts : () => NONE;
export { useHostList };

/** The app's names for its hosts, by server id. A host this app has not added has no name here. */
export function useHostLabels(): ReadonlyMap<string, string> {
  const hosts = useHostList();
  return useMemo(() => new Map(hosts.map(entry => [entry.serverId, entry.label])), [hosts]);
}

type Paseo = ReturnType<typeof host.usePaseo>;
/**
 * Whether this app lends plugins its connection to another host (Paseo 0.11 `getPaseoClient`, with `useHosts`): what
 * 所有主机 reads other hosts through. It opens no socket and needs no plugin on that host.
 */
export const canReachOtherHosts = (): boolean => typeof (host as HostModule).getPaseoClient === "function" && typeof (host as HostModule).useHosts === "function";
/** Another host's Paseo API over the app's own connection. Throws while that host is not online, or for a host the app does not know. */
export const hostClient = (serverId: string): Paseo => (host as unknown as { getPaseoClient(serverId: string): Paseo }).getPaseoClient(serverId);
