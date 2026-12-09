import type { PluginTheme } from "@getpaseo/plugin";
import { useSettings } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsSection, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { DISPLAY_DEFAULTS, displaySettings, QUOTA_PERCENT_MODES, type DisplaySettings, type QuotaPercentMode } from "../shared/display-settings";
import { t } from "../shared/text";
import { PALETTE_CHOICES, presetFor, type PaletteChoice } from "../shared/palette-choice";
import { fontSize, hairline, hue, isDarkTheme, onSolid, radius, space, tint, withAlpha, withPalette, type Hue } from "./kit";
import { presetPalette } from "./palette-presets";
import { themePalette } from "./theme-palette";

/**
 * Display switches of the observatory, in the board's 观测设置 and the plugin's settings screen: saved as the host setting
 * `display`, so every device shows the same thing: the running bar, the palette states and categories draw with, and
 * whether quota windows say what is used or what is left.
 */
export function DisplaySettingsSection({ theme }: { theme: PluginTheme }) {
  const settings = useSettings(displaySettings);
  const values: DisplaySettings = settings.status === "ready" ? settings.values : DISPLAY_DEFAULTS;
  const ready = settings.status === "ready" && !settings.saving;
  const save = (patch: Partial<DisplaySettings>) => { if (settings.status === "ready") void settings.save({ ...settings.values, ...patch }, settings.revision); };
  return <SettingsSection title={t("displaySettings.title")}>
    <SettingsCard>
      <SettingsSwitch label={t("displaySettings.runningBar")} hint={t("displaySettings.runningBarHint")} value={values.runningBar} disabled={!ready}
        error={settings.saveError ?? (settings.status === "error" || settings.status === "invalid" ? settings.error : null)}
        onValueChange={runningBar => save({ runningBar })} />
      <PalettePicker theme={theme} value={values.palette} disabled={!ready} onChange={palette => save({ palette })} />
      <SettingsSelect label={t("displaySettings.quotaPercent")} hint={t("displaySettings.quotaPercentHint")} value={values.quotaPercent} disabled={!ready}
        options={QUOTA_PERCENT_MODES.map(value => ({ value, label: quotaPercentNames[value]() }))} onValueChange={quotaPercent => save({ quotaPercent })} />
    </SettingsCard>
  </SettingsSection>;
}

/**
 * The colour choice as a grid of thumbnails, like the host's own theme picker: each a small board drawn with that choice's
 * palette on the current theme, its name under it, the picked one outlined in the accent, and what the picked one is
 * underneath. Six choices, so rows of three where they fit and two otherwise, never a ragged last row. Not one of the
 * host's settings rows, so it pads itself inside the card, as Vivid Activity's loader preview does.
 */
function PalettePicker({ theme, value, disabled, onChange }: { theme: PluginTheme; value: PaletteChoice; disabled: boolean; onChange: (choice: PaletteChoice) => void }) {
  const base = withPalette(theme, null), { colors } = base, label = t("displaySettings.palette"), [name, detail] = paletteText(value);
  const [width, setWidth] = useState(0);
  const columns = width >= 480 ? 3 : 2, tile = width ? Math.floor((width - space.sm * (columns - 1)) / columns) : null;
  return <View style={{ gap: space.sm, paddingHorizontal: space.md, paddingVertical: space.sm }}>
    <View style={{ gap: 2 }}>
      <Text style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "500" }}>{label}</Text>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("displaySettings.paletteHint")}</Text>
    </View>
    <View accessibilityRole="radiogroup" accessibilityLabel={label} onLayout={event => setWidth(Math.floor(event.nativeEvent.layout.width))}
      style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
      {PALETTE_CHOICES.map(choice => <PaletteTile key={choice} theme={base} choice={choice} selected={choice === value} disabled={disabled} width={tile}
        onPress={() => { if (choice !== value) onChange(choice); }} />)}
    </View>
    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>
      <Text style={{ color: colors.foreground, fontWeight: "600" }}>{name}</Text>{" · "}{detail}
    </Text>
  </View>;
}

function PaletteTile({ theme, choice, selected, disabled, width, onPress }: { theme: PluginTheme; choice: PaletteChoice; selected: boolean; disabled: boolean; width: number | null; onPress: () => void }) {
  const { colors } = theme, [name, detail] = paletteText(choice);
  return <Pressable accessibilityRole="radio" accessibilityLabel={name} accessibilityHint={detail} accessibilityState={{ checked: selected, disabled }}
    aria-checked={selected} disabled={disabled} onPress={onPress}
    style={state => ({ width: width ?? undefined, flexBasis: width ?? "45%", flexGrow: width ? 0 : 1, gap: space.xs + 2, padding: space.xs + 2, borderRadius: radius.lg,
      borderWidth: 2, borderColor: selected ? colors.accent : (state as { hovered?: boolean }).hovered ? colors.border : "transparent",
      opacity: disabled && !selected ? 0.6 : state.pressed ? 0.8 : 1 })}>
    <PaletteThumbnail theme={paletteTheme(theme, choice)} />
    <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: fontSize.small, fontWeight: selected ? "600" : "400" }}>{name}</Text>
  </Pressable>;
}

/**
 * The board in miniature: needs you and error as tinted cards with their line in the state's text colour (as the list
 * shows what to do or what failed), running and question as plain rows, each with its badge; then a chart of six categories.
 */
const ROWS: readonly (readonly [state: Hue, title: number, card: boolean])[] = [["amber", 0.85, true], ["red", 0.6, true], ["blue", 0.75, false], ["violet", 0.5, false]];
const BARS: readonly (readonly [category: Hue, height: number])[] = [["blue", 0.55], ["violet", 0.85], ["pink", 0.4], ["teal", 1], ["orange", 0.7], ["green", 0.5]];

function PaletteThumbnail({ theme }: { theme: PluginTheme }) {
  const { colors } = theme;
  return <View aria-hidden style={{ gap: 4, padding: space.sm, borderRadius: radius.md, borderWidth: hairline, borderColor: colors.border, backgroundColor: colors.surface0, overflow: "hidden" }}>
    {ROWS.map(([state, title, card]) => {
      const solid = hue(theme, state), badge = tint(theme, state);
      return <View key={state} style={{ flexDirection: "row", alignItems: "center", gap: 4, height: 11, paddingRight: 3, borderRadius: 3, backgroundColor: card ? hue(theme, state, "soft") : "transparent" }}>
        <View style={{ width: 2, alignSelf: "stretch", borderRadius: 1, backgroundColor: solid }} />
        <View style={{ width: 5, height: 5, borderRadius: 3, backgroundColor: solid }} />
        <View style={{ flex: 1 }}><View style={{ width: `${title * 100}%`, height: 3, borderRadius: 2, backgroundColor: card ? hue(theme, state, "text") : withAlpha(colors.foreground, 0.6) }} /></View>
        <View style={{ width: 18, height: 7, borderRadius: 4, alignItems: "center", justifyContent: "center", backgroundColor: badge }}>
          <View style={{ width: 8, height: 2, borderRadius: 1, backgroundColor: onSolid(theme, badge) }} />
        </View>
      </View>;
    })}
    <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 3, height: 16, marginTop: 2, paddingHorizontal: 2 }}>
      {BARS.map(([category, height]) => <View key={category} style={{ flex: 1, height: `${height * 100}%`, borderTopLeftRadius: 2, borderTopRightRadius: 2, backgroundColor: hue(theme, category) }} />)}
    </View>
  </View>;
}

const quotaPercentNames: Record<QuotaPercentMode, () => string> = { used: () => t("displaySettings.quotaPercentUsed"), remaining: () => t("displaySettings.quotaPercentRemaining") };

/** A choice's name and one line on what it is. */
const paletteText = (choice: PaletteChoice) => ({
  vivid: [t("displaySettings.paletteVivid"), t("displaySettings.paletteVividHint")], theme: [t("displaySettings.paletteTheme"), t("displaySettings.paletteThemeHint")],
  pastel: [t("displaySettings.palettePastel"), t("displaySettings.palettePastelHint")], earth: [t("displaySettings.paletteEarth"), t("displaySettings.paletteEarthHint")],
  colorblind: [t("displaySettings.paletteColorblind"), t("displaySettings.paletteColorblindHint")], mono: [t("displaySettings.paletteMono"), t("displaySettings.paletteMonoHint")],
} satisfies Record<PaletteChoice, readonly [name: string, detail: string]>)[choice];

/** The theme carrying a choice's palette: unchanged for vivid, the theme's own set for `theme`, else the preset's dark or light set. */
function paletteTheme<T extends PluginTheme>(theme: T, choice: PaletteChoice): T {
  const preset = presetFor(choice);
  return withPalette(theme, choice === "theme" ? themePalette(theme) : preset ? presetPalette(preset, isDarkTheme(theme)) : null);
}

/** The host theme as the observatory draws with it: carrying the palette the display setting picks, or unchanged for vivid. */
export function usePaletteTheme<T extends PluginTheme | undefined>(theme: T): T {
  const settings = useSettings(displaySettings);
  // While a view's read is on its way (or failed), keep the choice the last read gave, so it does not flash vivid.
  if (settings.status === "ready") lastPalette = settings.values.palette;
  return theme ? paletteTheme(theme, lastPalette) : theme;
}
/** The choice the last ready read gave. One host-wide setting, so one value for every view; written during render on purpose. */
let lastPalette: PaletteChoice = DISPLAY_DEFAULTS.palette;

/**
 * The display setting `quotaPercent`, for the Quota card and the 看板 chip: what the last ready read gave, so a window
 * never flips back to its used share while a read is on its way (or failed). One host-wide setting, so one value for
 * every view; written during render on purpose, like the palette.
 */
export function useQuotaPercent(): QuotaPercentMode {
  const settings = useSettings(displaySettings);
  // Anything but `remaining` (a value the schema would have dropped) reads as the default.
  if (settings.status === "ready") lastQuotaPercent = settings.values.quotaPercent === "remaining" ? "remaining" : "used";
  return lastQuotaPercent;
}
let lastQuotaPercent: QuotaPercentMode = DISPLAY_DEFAULTS.quotaPercent;
