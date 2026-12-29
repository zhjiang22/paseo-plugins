import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { t as kitText } from "../shared/i18n";
import { t } from "../shared/text";
import { withTimeout } from "./dashboard";

type Paseo = PluginHandlerContext["paseo"];
/** With the ledger's own budget (24 s) this stays inside the host's 30 s plugin RPC limit. */
const READ_AGENT_MS = 5_000;

/**
 * The plugin's own client, for work that outlives the RPC that asked for it: queued, on a timer, or not awaited. From Paseo 0.23 an
 * RPC's `context.paseo` is the caller's and is closed once the handler returns. Undefined on older hosts, where every client is the
 * plugin's own and stays open (and in the 0.11.1 SDK types the package builds against).
 * It sees and may do everything, while a caller may be limited to some projects or lack a permission, and the host asks it for
 * nothing of the caller's: the two functions below do, before an RPC is handed this client.
 */
export function ownClient(server: object): Paseo | undefined {
  return (server as { paseo?: Paseo }).paseo;
}

/** Whether the account behind an RPC holds `permission` (hosts that give the plugin a client of its own name the account). */
function callerMay(context: object, permission: string): boolean {
  return !!(context as { account?: { permissions?: readonly string[] } }).account?.permissions?.includes(permission);
}

/**
 * The client the ledger messages `agentId` with for this caller: they need `workspace.write`, and their own client has to be able to
 * read the Agent (the host refuses that outside their limits; one that is gone reads as null, which the ledger answers). No
 * `agentId`: there is no message to send.
 */
export async function messagingClient(own: Paseo | undefined, context: PluginHandlerContext, agentId: string | undefined): Promise<Paseo> {
  if (!own) return context.paseo;
  if (!callerMay(context, "workspace.write")) throw new Error(t("serverAccess.cannotMessage"));
  if (agentId !== undefined) await withTimeout(context.paseo.agents.ref(agentId).refresh(), READ_AGENT_MS, kitText("kitDeferredServer.readAgentTimeout"));
  return own;
}

/** The client a launch goes on with after its RPC. Whether the caller may work in the project is `LaunchService`'s check. */
export function launchingClient(own: Paseo | undefined, context: PluginHandlerContext): Paseo {
  if (!own) return context.paseo;
  if (!callerMay(context, "workspace.manage") || !callerMay(context, "workspace.write")) throw new Error(t("serverAccess.cannotLaunch"));
  return own;
}
