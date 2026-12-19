import { useSyncExternalStore } from "react";
import type { LocalePreference } from "./i18n.ts";

export const LOCALE_STORAGE_KEY = "paseo-im:locale";

const listeners = new Set<() => void>();
let snapshot: LocalePreference | null = null;

export interface LocaleStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function parseLocalePreference(raw: string | null): LocalePreference {
  return raw === "en" || raw === "zh-CN" ? raw : "auto";
}

export function readStoredLocalePreference(storage: LocaleStorage | undefined): LocalePreference {
  try {
    return parseLocalePreference(storage?.getItem(LOCALE_STORAGE_KEY) ?? null);
  } catch {
    return "auto";
  }
}

export function writeStoredLocalePreference(storage: LocaleStorage | undefined, value: LocalePreference): void {
  try {
    storage?.setItem(LOCALE_STORAGE_KEY, value);
  } catch {
    // Device-local preference only; unavailable storage falls back to in-memory state.
  }
}

function localStorage(): LocaleStorage | undefined {
  try {
    return (globalThis as { localStorage?: LocaleStorage }).localStorage;
  } catch {
    return undefined;
  }
}

function readPreference(): LocalePreference {
  if (snapshot !== null) return snapshot;
  snapshot = readStoredLocalePreference(localStorage());
  return snapshot;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setLocalePreference(value: LocalePreference): void {
  snapshot = value;
  writeStoredLocalePreference(localStorage(), value);
  for (const listener of listeners) listener();
}

export function useLocalePreference(): [LocalePreference, (value: LocalePreference) => void] {
  const value = useSyncExternalStore(
    subscribe,
    readPreference,
    () => "auto" as const,
  );
  return [value, setLocalePreference];
}
