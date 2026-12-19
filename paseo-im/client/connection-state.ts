import type { Connection, Policy, Target } from "../shared/config.ts";

export interface ConnectionDraft {
  name: string;
  enabled: boolean;
  target: Target | null;
  bindings: Record<string, Target>;
  policy: Policy;
}

export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function connectionDraftSnapshot(draft: ConnectionDraft): string {
  return stableStringify({
    name: draft.name,
    enabled: draft.enabled,
    target: draft.target,
    bindings: draft.bindings,
    policy: draft.policy,
  });
}

export interface ReconciledSavedConnection extends ConnectionDraft {
  revision: number;
  snapshot: string;
}

/** Reconcile the local form with the saved connection returned by the server
 * (trimmed name, migrated bindings, bumped revision) rather than the pre-save draft. */
export function reconcileSavedConnection(connection: Connection): ReconciledSavedConnection {
  const bindings = connection.bindings as Record<string, Target>;
  const draft: ConnectionDraft = {
    name: connection.name,
    enabled: connection.enabled,
    target: connection.target,
    bindings,
    policy: connection.policy,
  };
  return {
    ...draft,
    revision: connection.revision,
    snapshot: connectionDraftSnapshot(draft),
  };
}
