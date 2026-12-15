import { homedir } from "node:os";
import { dirname } from "node:path";
import type { PaseoApi } from "./paseo-types";
import { DROID_PROVIDER, providerRoots, providerSource } from "./tokens/roots";
import { object } from "./tokens/values";
import { ZcodeSessions, type ZcodeSessionOptions } from "./zcode-session";

const OTHER_BUILTINS = new Set(["claude", "codex", "grok", "pi", "kimi", "antigravity"]);
/**
 * Providers whose agents keep their log's session id in Paseo's plugin envelope, `plugin:{"version":1,"data":{"sessionId":…}}`:
 * ZCode, Antigravity and Command Code (the `commandcode` provider plugin, #47).
 */
const ENVELOPE_PROVIDERS = new Set(["zcode", "antigravity", "commandcode"]);
/**
 * Pure provider id decoding. Reading ZCode's bridge map belongs to the owning service's TokenSessions. Paseo's antigravity
 * provider still opens agents saved before Paseo 0.16.2, whose envelope holds `conversationId` instead of `sessionId`
 * (COMPAT(antigravityStreamJson), until 2027-11-19): for that provider only, it is read when `sessionId` is absent.
 */
export function tokenSessionId(provider: unknown, persistence: unknown): string | null {
  const record = object(persistence);
  if (typeof record.sessionId !== "string") return null;
  const id = record.sessionId.trim();
  if (typeof provider !== "string" || !ENVELOPE_PROVIDERS.has(provider) || !id.startsWith("plugin:")) return id.slice(0, 256) || null;
  if (id.length > 8192) return null;
  try {
    const envelope = object(JSON.parse(id.slice(7))), data = envelope.version === 1 ? object(envelope.data) : null;
    const session = data && (data.sessionId === undefined && provider === "antigravity" ? data.conversationId : data.sessionId);
    return typeof session === "string" && session.trim().length > 0 && session.length <= 256 ? session.trim() : null;
  } catch { return null; }
}

export class TokenSessions {
  private readonly zcode: ZcodeSessions;
  private custom = new Map<string, ZcodeSessions>();
  private expiresAt = -Infinity;
  private pending: Promise<void> | null = null;
  private readonly now: () => number;
  constructor(private readonly options: ZcodeSessionOptions = {}) {
    this.zcode = new ZcodeSessions(options); this.now = options.now ?? Date.now;
  }
  /**
   * The session id an Agent's token calls carry. Factory Droid's (`droid-native`) are the observatory's own turn records, which
   * carry the Agent's id (`agentId`): its persistence holds the plugin's timeline, not a log's session id.
   */
  async resolve(provider: unknown, persistence: unknown, paseo?: Pick<PaseoApi, "config">, agentId?: string): Promise<string | null> {
    if (provider === DROID_PROVIDER) return agentId?.trim().slice(0, 256) || null;
    if (typeof provider === "string" && !OTHER_BUILTINS.has(provider) && paseo?.config?.get) await this.refresh(paseo);
    const aliases = (typeof provider === "string" ? this.custom.get(provider) : undefined) ?? (provider === "zcode" ? this.zcode : undefined);
    const id = tokenSessionId(aliases ? "zcode" : provider, persistence);
    return aliases && id ? aliases.resolve(id) : id;
  }

  /** Only actual provider definitions identify a custom ZCode provider; its display id is never guessed. */
  private refresh(paseo: Pick<PaseoApi, "config">): Promise<void> {
    if (this.pending) return this.pending;
    if (this.now() < this.expiresAt) return Promise.resolve();
    this.pending = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const { config } = await Promise.race([paseo.config.get(), new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("READ_ERROR")), 1500); timer.unref?.();
        })]);
        const providers = Object.fromEntries(Object.entries(object(config.providers)).filter(([id, raw]) => providerSource(id, object(raw)) === "zcode"));
        const roots = await providerRoots(providers, { home: this.options.home ?? homedir(), env: this.options.env ?? process.env });
        this.custom = new Map(Object.keys(providers).map(id => [id, new ZcodeSessions({ ...this.options,
          homes: roots.filter(root => root.provider === id).map(root => dirname(dirname(root.path))),
        })]));
      } catch { /* Preserve the last known definitions until the daemon can be read again. */ }
      finally { if (timer) clearTimeout(timer); }
    })().finally(() => { this.expiresAt = this.now() + 300_000; this.pending = null; });
    return this.pending;
  }
}
