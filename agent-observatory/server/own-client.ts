import type { PaseoApi } from "./paseo-types";

/**
 * The plugin's own client, for work that outlives the RPC that asked for it: queued, on a timer, or not awaited. From Paseo 0.23 an
 * RPC's `context.paseo` is the caller's and is closed once the handler returns; hooks already get this one. Undefined on older
 * hosts, where every client is the plugin's own and stays open (and in the 0.11.1 SDK types the package builds against).
 * It sees every session, while a caller may be limited to some projects: let the caller's client read a session first.
 */
export function ownClient(server: object): PaseoApi | undefined {
  return (server as { paseo?: PaseoApi }).paseo;
}
