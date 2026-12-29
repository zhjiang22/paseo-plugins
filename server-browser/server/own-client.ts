import type { PluginHandlerContext } from '@getpaseo/plugin/server';

type Paseo=PluginHandlerContext['paseo'];

/**
 * The plugin's own client. From Paseo 0.23 an RPC's `context.paseo` is the caller's: it lists only what that caller may see and is
 * closed once the handler returns, so whatever is shared between callers, decides that a workspace is gone, or may outlive its RPC
 * uses this one. Undefined on older hosts, where every client is the plugin's own and stays open (and in the 0.11.1 SDK types the
 * package builds against). It sees and may do everything: CallerAccess says what a caller may hear about.
 */
export function ownClient(server:object):Paseo|undefined{return (server as {paseo?:Paseo}).paseo;}

/** Whether the account behind an RPC holds `permission` (hosts that give the plugin a client of its own name the account, and do not ask when that client is used). */
export function callerMay(context:object,permission:string):boolean{
  return !!(context as {account?:{permissions?:readonly string[]}}).account?.permissions?.includes(permission);
}
