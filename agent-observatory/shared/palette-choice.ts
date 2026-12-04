/**
 * The observatory's colour choice (display setting `palette`): `vivid`, the plugin's own bright set and the default;
 * `theme`, a set made from the Paseo theme's own status and accent colours (client/theme-palette.ts); or one preset.
 * Each preset follows its own rule, so they look different at a glance:
 *   pastel      the rainbow at low chroma: light, chalky marks on dark themes, soft mid-tones on light ones
 *   earth       earth tones only: brick, clay, ochre, olive, moss, slate, plum
 *   colorblind  Okabe–Ito, tuned in lightness so the states stay apart under protanopia, deuteranopia and tritanopia
 *   mono        neutral greys on a wide lightness ladder; only the four status meanings keep colour (blue running,
 *               green done, amber needs you, red error)
 * Each has a dark and a light set, checked on every known theme of its appearance (tests/palette-presets.test.ts).
 * States never rely on colour alone: every one keeps its own glyph and label (client/status.tsx), which is what lets
 * mono give question, unread and quota a grey each. This file stays free of the tables, so the resident sidebar can follow the choice;
 * the tables are in client/palette-presets.ts.
 */
export const PRESET_IDS = ["pastel", "earth", "colorblind", "mono"] as const;
export type PresetId = (typeof PRESET_IDS)[number];
export const PALETTE_CHOICES = ["vivid", "theme", ...PRESET_IDS] as const;
export type PaletteChoice = (typeof PALETTE_CHOICES)[number];

/** The table preset a choice means; null for `vivid`, and for `theme`, which is built from the host theme instead. */
export function presetFor(choice: PaletteChoice): PresetId | null {
  return choice === "vivid" || choice === "theme" ? null : choice;
}

/** Each preset's amber and red marks and its red text (dark set, light set), for the sidebar badges, which never load the tables. */
export const PRESET_BADGES: Record<PresetId, { readonly dark: readonly [amber: string, red: string, redText: string]; readonly light: readonly [amber: string, red: string, redText: string] }> = {
  pastel: { dark: ["#FFE9B5", "#D58487", "#DC8B8D"], light: ["#9E9144", "#A03F40", "#A03F40"] },
  earth: { dark: ["#FFD988", "#CA6E5D", "#E68875"], light: ["#AD8C28", "#852919", "#852919"] },
  colorblind: { dark: ["#F0E442", "#D55E01", "#F97F38"], light: ["#A69000", "#973F00", "#973F00"] },
  mono: { dark: ["#FFC758", "#EF5E61", "#FF7676"], light: ["#BB7E00", "#C2272D", "#C1272D"] },
};
