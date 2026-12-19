import type { ImSettings } from "../shared/settings.ts";
import type { NumericKey } from "./settings-diff.ts";

export interface SettingsFormDraft {
  base: { values: ImSettings; revision: string };
  drafts: Record<NumericKey, string>;
  busyMode: ImSettings["busyMode"];
  conflict: boolean;
}

const draftsByHost = new Map<string, SettingsFormDraft>();

export function readSettingsFormDraft(hostId: string): SettingsFormDraft | null {
  return draftsByHost.get(hostId) ?? null;
}

export function writeSettingsFormDraft(hostId: string, draft: SettingsFormDraft): void {
  draftsByHost.set(hostId, draft);
}

export function clearSettingsFormDraft(hostId?: string): void {
  if (hostId === undefined) draftsByHost.clear();
  else draftsByHost.delete(hostId);
}
