import type { PaseoApi } from "../paseo-types";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { StatsDirectory } from "../stats-directory";
import { ownClient } from "../own-client";
import { CallerAccess } from "../caller-access";
import { digestSchema } from "../../shared/digest";
import { getTokenLive, getTokens, type TokenSource } from "../../shared/tokens";
import { TokenStore, type TokenStoreOptions } from "./store";
import { buildTokenLive } from "./live";
import { tokensInScope } from "./scope";
import { LocalTokenCallSource } from "./source";
import { DAY } from "./types";

export interface TokenModule {
  /** 复盘's token calls, and 恢复后续跑's marker look-up in a session's own logs after a restart (server/resume). */
  source: LocalTokenCallSource;
  /** Looks for custom provider log roots in the daemon config (rate limited; safe to call on every hook). */
  discover(paseo: PaseoApi): void;
  close(): Promise<void>;
}

/**
 * The log sources 复盘 can show (its `tokens.source`, shared/digest): a session of another source is left out of its
 * token history rather than failing the whole digest, until that schema lists the source too.
 */
export const digestTokenSources = (): ReadonlySet<TokenSource> => new Set(digestSchema.shape.tokens.unwrap().shape.source.options);

/**
 * Background provider-log ingestion; RPC reads only project the in-memory ledger. `zones` (server/device-zone) learns the
 * device's time zone from the Token page's reads, as it does from the statistics pages'. `store`: roots, data directory
 * and clock for tests. `access`: a caller who may not see every session gets only what theirs add up to.
 */
export function registerTokens(server: PluginServerContext, deps: { directory: StatsDirectory; zones?: { note(zone: unknown): void }; store?: Omit<TokenStoreOptions, "agents">; access?: CallerAccess }): TokenModule {
  const access = deps.access ?? new CallerAccess(server);
  const store = new TokenStore({ ...deps.store, agents: deps.directory }), own = ownClient(server);
  // Not waited for, so it can outlive the call that asked; it reads the provider config only, which stays on the server.
  const discover = (paseo: PaseoApi) => { void store.discover(own ?? paseo); };
  server.handle(getTokens, async (input, context) => { const { paseo } = context; deps.zones?.note(input.timeZone); discover(paseo); return store.read(input, paseo, await access.scope(context)); });
  server.handle(getTokenLive, async (input, context) => {
    const { paseo } = context; deps.zones?.note(input.timeZone); discover(paseo);
    void deps.directory.refresh(paseo);
    const scope = await access.scope(context), now = Date.now();
    // Whose a provider session is, only the walk tells.
    if (scope && !deps.directory.loaded) await deps.directory.refresh(paseo);
    const { data, directory } = scope ? tokensInScope(store.data, deps.directory, scope, now - 2 * DAY) : { data: store.data, directory: deps.directory };
    return buildTokenLive(data, input, now, directory);
  });
  return { source: new LocalTokenCallSource(store.ingester, store.initialized, { sources: digestTokenSources() }), discover, close: () => store.close() };
}
