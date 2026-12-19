import type { Connection } from "../shared/config.ts";
import type { ImTranslate } from "./i18n.ts";

export type ConnectionStatus = "paused" | "attention" | "pendingGroups" | "noDestination" | "connecting" | "ready";

/** i18n message keys for each connection status code. */
export const STATUS_KEYS = {
  paused: "status.paused",
  attention: "status.attention",
  pendingGroups: "status.pendingGroups",
  noDestination: "status.noDestination",
  connecting: "status.connecting",
  ready: "status.ready",
} as const;

export function statusText(connection: {
  config: Connection;
  running: boolean;
  lastError: string | null;
  ready: boolean;
  pendingGroups: unknown[];
}): { code: ConnectionStatus; tone: "ok" | "warn" | "idle" } {
  if (!connection.config.enabled) return { code: "paused", tone: "idle" };
  if (connection.lastError) return { code: "attention", tone: "warn" };
  if (connection.pendingGroups.length > 0) return { code: "pendingGroups", tone: "warn" };
  if (!connection.config.target && Object.keys(connection.config.bindings).length === 0) {
    return { code: "noDestination", tone: "warn" };
  }
  if (!connection.running) return { code: "connecting", tone: "idle" };
  return { code: "ready", tone: "ok" };
}

export const PAIRING_KEYS = {
  none: "pairing.none",
  preparing: "pairing.preparing",
  pending: "pairing.pending",
  scanned: "pairing.scanned",
  ok: "pairing.ok",
  expired: "pairing.expired",
  failed: "pairing.failed",
} as const;

export function pairingStatusLabel(t: ImTranslate, status: string, detail?: string | null): string {
  const key = Object.hasOwn(PAIRING_KEYS, status) ? PAIRING_KEYS[status as keyof typeof PAIRING_KEYS] : null;
  const base = key ? t(key) : status;
  return detail ? `${base}: ${detail}` : base;
}
