import type { ImSettings } from "../shared/settings.ts";

export const NUMERIC_FIELDS = [
  {
    key: "imageMaxDownloadMb",
    min: 1,
    max: 200,
    integer: false,
    labelKey: "settings.imageMaxDownloadMb",
    hintKey: "settings.imageMaxDownloadMbHint",
  },
  {
    key: "imageMaxSingleMb",
    min: 1,
    max: 20,
    integer: false,
    labelKey: "settings.imageMaxSingleMb",
    hintKey: "settings.imageMaxSingleMbHint",
  },
  {
    key: "imageMaxTotalMb",
    min: 1,
    max: 100,
    integer: false,
    labelKey: "settings.imageMaxTotalMb",
    hintKey: "settings.imageMaxTotalMbHint",
  },
  {
    key: "imageMaxCount",
    min: 1,
    max: 20,
    integer: true,
    labelKey: "settings.imageMaxCount",
    hintKey: "settings.imageMaxCountHint",
  },
  {
    key: "attachmentTtlHours",
    min: -1,
    max: 8760,
    integer: false,
    labelKey: "settings.attachmentTtlHours",
    hintKey: "settings.attachmentTtlHoursHint",
  },
  {
    key: "deferTimeoutMinutes",
    min: 5,
    max: 720,
    integer: true,
    labelKey: "settings.deferTimeoutMinutes",
    hintKey: "settings.deferTimeoutMinutesHint",
  },
] as const;

export type NumericKey = (typeof NUMERIC_FIELDS)[number]["key"];

export type SettingsFieldError =
  | { code: "invalidNumber" }
  | { code: "notInteger" }
  | { code: "outOfRange"; min: number; max: number };

export interface SettingsDraftValidation {
  parsed: Partial<Record<NumericKey, number>>;
  errors: Partial<Record<NumericKey, SettingsFieldError>>;
  hasErrors: boolean;
}

export function validateSettingsDrafts(drafts: Record<NumericKey, string>): SettingsDraftValidation {
  const errors: Partial<Record<NumericKey, SettingsFieldError>> = {};
  const parsed: Partial<Record<NumericKey, number>> = {};
  for (const field of NUMERIC_FIELDS) {
    const raw = drafts[field.key].trim();
    if (!raw) {
      errors[field.key] = { code: "invalidNumber" };
      continue;
    }
    const num = Number(raw);
    if (!Number.isFinite(num)) {
      errors[field.key] = { code: "invalidNumber" };
      continue;
    }
    if (field.integer && !Number.isInteger(num)) {
      errors[field.key] = { code: "notInteger" };
      continue;
    }
    if (num < field.min || num > field.max) {
      errors[field.key] = { code: "outOfRange", min: field.min, max: field.max };
      continue;
    }
    parsed[field.key] = num;
  }
  return { parsed, errors, hasErrors: Object.keys(errors).length > 0 };
}

/** A numeric draft differs from the loaded base when it is unparsable or numerically different. */
export function isNumericDraftDirty(draft: string, base: number, parsed: number | undefined): boolean {
  return parsed === undefined ? draft.trim() !== String(base) : parsed !== base;
}

export function dirtySettingsFields(
  base: ImSettings,
  drafts: Record<NumericKey, string>,
  parsed: Partial<Record<NumericKey, number>>,
  busyMode: ImSettings["busyMode"],
): { numeric: NumericKey[]; busy: boolean; dirty: boolean } {
  const numeric = NUMERIC_FIELDS.filter((field) =>
    isNumericDraftDirty(drafts[field.key], base[field.key], parsed[field.key]),
  ).map((field) => field.key);
  const busy = busyMode !== base.busyMode;
  return { numeric, busy, dirty: numeric.length > 0 || busy };
}

/** Build a save payload from the loaded base, overwriting only fields edited locally. */
export function applySettingsDraft(
  base: ImSettings,
  dirtyNumeric: readonly NumericKey[],
  parsed: Partial<Record<NumericKey, number>>,
  busyMode: ImSettings["busyMode"],
): ImSettings {
  const payload: ImSettings = { ...base };
  for (const key of dirtyNumeric) {
    const value = parsed[key];
    if (value !== undefined) (payload as Record<string, unknown>)[key] = value;
  }
  if (busyMode !== base.busyMode) payload.busyMode = busyMode;
  return payload;
}

export function sameSettingsValues(left: ImSettings, right: ImSettings): boolean {
  return left.busyMode === right.busyMode && NUMERIC_FIELDS.every((field) => left[field.key] === right[field.key]);
}
