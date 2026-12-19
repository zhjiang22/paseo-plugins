import type { PluginHandlerContext } from "@getpaseo/plugin/server";

/**
 * Daemon API types, derived from the plugin SDK's own contracts instead of
 * imported from `@getpaseo/client`. Paseo compiles a plugin from source and
 * resolves type imports too, but it injects only `@getpaseo/plugin`; deriving
 * the types from it keeps `@getpaseo/client` a development dependency, so a
 * host upgrade never forces this package to ship a fixed client copy.
 */
export type PaseoApi = PluginHandlerContext["paseo"];
type Agents = PaseoApi["agents"];
export type PaseoAgentHandle = ReturnType<Agents["ref"]>;
export type PaseoAgentRunResult = Awaited<ReturnType<PaseoAgentHandle["waitForFinish"]>>;
