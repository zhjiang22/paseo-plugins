import assert from "node:assert/strict";
import Module from "node:module";
import test from "node:test";
import { createElement } from "react";
import type { PluginTheme } from "@getpaseo/plugin";
import type { KitPalette } from "../client/kit";

// The kit draws with React Native; load it with react-native-web and only the host's icon stubbed.
const loader = Module as unknown as { _resolveFilename(request: string, ...rest: unknown[]): string; _cache: Record<string, unknown> };
const web = require("react-native-web");
const stubs: Record<string, unknown> = {
  "react-native": web,
  "@getpaseo/plugin/client/react-native": { Icon: () => createElement("i"), Modal: Object.assign(() => null, { Content: () => null }), ScrollView: web.ScrollView, TextInput: web.TextInput },
};
for (const [name, value] of Object.entries(stubs)) loader._cache[`\0palette-presets:${name}`] = { id: `\0palette-presets:${name}`, filename: `\0palette-presets:${name}`, loaded: true, exports: value };
const resolveFilename = loader._resolveFilename;
loader._resolveFilename = function (request, ...rest) { return request in stubs ? `\0palette-presets:${request}` : resolveFilename.call(this, request, ...rest); };
const kit = require("../client/kit") as typeof import("../client/kit");
const { contrast, hue, isDarkTheme, onSolid, paletteMode, tint, vividOr, withPalette } = kit;
const { presetPalette } = require("../client/palette-presets") as typeof import("../client/palette-presets");
const { themePalette } = require("../client/theme-palette") as typeof import("../client/theme-palette");
const { PALETTE_CHOICES, PRESET_BADGES, PRESET_IDS, presetFor } = require("../shared/palette-choice") as typeof import("../shared/palette-choice");

// Paseo's default themes, as preview/themes.js has them.
const paseoLight: PluginTheme = { colors: { surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", border: "#e4e4e7", foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff", statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b" } };
const paseoDark: PluginTheme = { colors: { surface0: "#181B1A", surface1: "#1E2120", surface2: "#272A29", border: "#252B2A", foreground: "#fafafa", foregroundMuted: "#A1A5A4", accent: "#20744A", accentForeground: "#ffffff", statusSuccess: "#6cb17b", statusWarning: "#c09664", statusDanger: "#d8847b" } };
const hues = ["blue", "sky", "cyan", "teal", "green", "lime", "amber", "orange", "red", "pink", "fuchsia", "violet", "indigo", "gray"] as const;
const status = ["blue", "amber", "violet", "red", "orange", "pink", "green"] as const;

/**
 * Paseo's two default themes, the twelve Terracotta Themes and the custom theme's default, as Paseo hands a contributed
 * theme to plugins (surface0/1/2 = background/raised/control, accentForeground = background; the status colours are
 * Paseo's own). Rows: id, appearance, then background raised control border foreground
 * mutedForeground ring accent, from claude-theme/shared/generated/themes.ts.
 */
const terracotta = `claude-code-dark|dark|1A1A1A 262626 373737 505050 FFFFFF B9B9B9 8C8C8C D77757
claude-code-light|light|FAF9F5 F0EEE6 E8E4D7 DAD5C4 151412 64635D 737169 B54821
cocoa-night|dark|1D1916 2B251F 3E352E 594E44 F8F4F2 BEB8B2 928B84 D77757
blueberry-night|dark|181A22 222532 323647 4A4F64 F3F5FB B5B9C5 888B9A B1B9F9
sakura-latte|light|FFF7F8 FEE7EB FFD9E0 F7C6D0 191213 6E5D60 816A6F B4415B
matcha-latte|light|F6FBF4 E8F1E3 DBEAD1 C9DCBC 121511 5F655A 6C7466 B54821
harbor-night|dark|131B22 1B2833 273949 3D5366 F0F6FC AFBCC7 808F9B 00C7DF
glacier-latte|light|F5FAFF E5EFF9 D5E6F6 C1D8ED 111417 5C646B 68727C 0D6BCD
velvet-night|dark|1D1821 2A2331 3C3246 564A62 F7F3FB BBB5C2 918998 F27CC2
orchid-latte|light|FBF7FE F1EAF9 EADEF6 DDCEEC 151317 65606B 756E7B AA408D
lagoon-night|dark|101D1E 162A2C 213C3F 35575B EEF7F8 ADBFC1 7C9193 F4AF2D
lagoon-latte|light|F2FBFC E0F2F4 CDEAEE B6DDE2 101516 586668 637577 00797E
custom-default|dark|0E1D20 132A30 1C3D44 2F5761 EDF7FA AABFC4 799197 EF59AA`;
const themes: Record<string, { theme: PluginTheme }> = { "paseo-dark": { theme: paseoDark }, "paseo-light": { theme: paseoLight } };
for (const line of terracotta.split("\n")) {
  const [id, appearance, list] = line.split("|") as [string, "dark" | "light", string];
  const [background, raised, control, border, foreground, muted, , accent] = list.split(" ").map(hex => `#${hex}`) as string[];
  const status = (appearance === "dark" ? paseoDark : paseoLight).colors;
  themes[id] = { theme: { colors: { surface0: background!, surface1: raised!, surface2: control!, border: border!, foreground: foreground!, foregroundMuted: muted!, accent: accent!, accentForeground: background!,
    statusSuccess: status.statusSuccess, statusWarning: status.statusWarning, statusDanger: status.statusDanger } } };
}

// OKLab distance ×100, as the dataviz palette checks measure how far two colours sit apart.
const linear = (hex: string) => [1, 3, 5].map(offset => { const v = parseInt(hex.slice(offset, offset + 2), 16) / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }) as [number, number, number];
const oklabOf = ([r, g, b]: readonly number[]) => {
  const l = Math.cbrt(0.4122214708 * r! + 0.5363325363 * g! + 0.0514459929 * b!), m = Math.cbrt(0.2119034982 * r! + 0.6806995451 * g! + 0.1073969566 * b!), s = Math.cbrt(0.0883024619 * r! + 0.2817188376 * g! + 0.6299787005 * b!);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s] as const;
};
const oklab = (hex: string) => oklabOf(linear(hex));
const chroma = (hex: string) => { const [, a, b] = oklab(hex); return Math.hypot(a, b); };
const distance = (a: string, b: string) => { const x = oklab(a), y = oklab(b); return 100 * Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]); };
// Machado et al. (2009) at full severity, applied in linear RGB.
const deficiencies = {
  protanopia: [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
  deuteranopia: [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.011820, 0.042940, 0.968881]],
  tritanopia: [[1.255528, -0.076749, -0.178779], [-0.078411, 0.930809, 0.147602], [0.004733, 0.691367, 0.303900]],
} as const;
const seenWith = (matrix: readonly (readonly number[])[], hex: string) => { const rgb = linear(hex); return oklabOf(matrix.map(row => Math.min(1, Math.max(0, row[0]! * rgb[0] + row[1]! * rgb[1] + row[2]! * rgb[2])))); };
const closestSeenWith = (matrix: readonly (readonly number[])[], colors: readonly string[]) => Math.min(...colors.flatMap((a, i) => colors.slice(i + 1).map(b => {
  const x = seenWith(matrix, a), y = seenWith(matrix, b); return 100 * Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
})));
const closest = (colors: readonly string[]) => Math.min(...colors.flatMap((a, i) => colors.slice(i + 1).map(b => distance(a, b))));

test("the vivid palette stays the default and is unchanged", () => {
  assert.equal(withPalette(paseoDark, null), paseoDark);
  assert.equal(paletteMode(paseoDark), "vivid");
  assert.equal(hue(paseoDark, "blue"), "#60A5FA");
  assert.equal(hue(paseoLight, "blue"), "#3B82F6");
  assert.equal(hue(paseoLight, "red", "text"), "#BE123C");
  assert.equal(hue(paseoDark, "amber", "soft"), "#FBBF2438");
  assert.equal(onSolid(paseoDark, "#FBBF24"), "#ffffff");
  assert.equal(vividOr(paseoDark, "#FF4FB8", "pink"), "#FF4FB8");
  assert.equal(tint(paseoDark, "pink"), hue(paseoDark, "pink"));
  assert.equal(presetFor("vivid"), null);
});

test("a preset rides on one stable copy of the host theme", () => {
  const soft = presetPalette("pastel", true), warm = presetPalette("earth", true);
  const themed = withPalette(paseoDark, soft);
  assert.notEqual(themed, paseoDark);
  assert.equal(withPalette(paseoDark, soft), themed);
  assert.equal(presetPalette("pastel", true), soft);
  assert.equal(withPalette(themed, soft), themed);
  assert.equal(withPalette(themed, null), paseoDark);
  assert.equal(withPalette(withPalette(paseoDark, warm), soft), themed);
  assert.equal(paletteMode(themed), "preset");
  assert.deepEqual(themed.colors, paseoDark.colors);
  assert.equal(withPalette(undefined, soft), undefined);
  assert.equal(hue(themed, "blue"), soft.blue[0]);
  assert.equal(vividOr(themed, "#FF4FB8", "pink"), soft.pink[0]);
});

/** Text at 4.5:1 on all three surfaces, marks at 3:1 on surface0 and surface1, and readable ink on a solid and on a tint. */
function assertReadable(name: string, base: PluginTheme, palette: KitPalette) {
  const theme = withPalette(base, palette), { surface0, surface1, surface2 } = base.colors;
  for (const hueName of hues) {
    const [solid, text] = palette[hueName];
    for (const surface of [surface0, surface1, surface2]) assert.ok(contrast(text, surface) >= 4.5, `${name} ${hueName} text ${text} on ${surface}: ${contrast(text, surface).toFixed(2)}`);
    // Amber may sit at 2.6:1 on the raised surface, so it stays amber on light themes; everything else keeps 3:1.
    assert.ok(contrast(solid, surface0) >= 3 && contrast(solid, surface1) >= (hueName === "amber" ? 2.6 : 3), `${name} ${hueName} mark ${solid}: ${contrast(solid, surface0).toFixed(2)} / ${contrast(solid, surface1).toFixed(2)}`);
    const ink = onSolid(theme, solid), fill = tint(theme, hueName);
    assert.ok(contrast(ink, solid) >= Math.min(4.5, contrast("#ffffff", hue(base, hueName))), `${name} ${hueName}: ${ink} on ${solid}`);
    assert.ok(contrast(onSolid(theme, fill), fill) >= 4.5, `${name} ${hueName}: ink on the tint ${fill}`);
  }
}
for (const id of PRESET_IDS) test(`preset ${id}: on every theme of its appearance, text reads at 4.5:1 and marks at 3:1`, () => {
  for (const [name, { theme: base }] of Object.entries(themes)) assertReadable(name, base, presetPalette(id, isDarkTheme(base)));
});

const vividClosest = { dark: closest(status.map(name => hue(paseoDark, name))), light: closest(status.map(name => hue(paseoLight, name))) };
for (const id of PRESET_IDS.filter(id => id !== "mono")) test(`preset ${id}: the statuses sit further apart than in the vivid set, and all fourteen hues differ`, () => {
  for (const dark of [true, false]) {
    const preset = presetPalette(id, dark), marks = status.map(name => preset[name][0]), side = dark ? "dark" : "light";
    assert.ok(closest(marks) >= Math.max(9, vividClosest[side]), `${id} ${side}: closest statuses ${closest(marks).toFixed(1)}`);
    assert.equal(new Set(hues.map(name => preset[name][0])).size, hues.length, `${id} ${side}`);
  }
});

test("preset colorblind: the statuses stay apart under protanopia, deuteranopia and tritanopia, where vivid's collapse", () => {
  for (const dark of [true, false]) {
    const preset = presetPalette("colorblind", dark), marks = status.map(name => preset[name][0]), vivid = status.map(name => hue(dark ? paseoDark : paseoLight, name));
    for (const [kind, matrix] of Object.entries(deficiencies)) {
      assert.ok(closestSeenWith(matrix, marks) >= 7, `${dark ? "dark" : "light"} ${kind}: ${closestSeenWith(matrix, marks).toFixed(1)}`);
      assert.ok(closestSeenWith(matrix, marks) > closestSeenWith(matrix, vivid), kind);
    }
  }
});

test("preset mono: neutral greys, colour only for running, done, needs you and errors, and states that share a colour keep their own glyph", () => {
  const source = require("node:fs").readFileSync(require.resolve("../client/status.tsx"), "utf8") as string;
  const phaseLooks = [...source.matchAll(/^  (\w+): \{ get label\(\) .*?hue: "(\w+)", icon: "(\w+)"/gm)].map(([, phase, hueName, icon]) => ({ phase: phase!, hue: hueName!, icon: icon! }));
  assert.equal(phaseLooks.length, 18, "client/status.tsx phases");
  const signals = new Set<string>(["blue", "green", "amber", "red"]);
  for (const dark of [true, false]) {
    const preset = presetPalette("mono", dark), side = dark ? "dark" : "light";
    for (const name of hues) assert.ok(signals.has(name) ? chroma(preset[name][0]) >= 0.1 : chroma(preset[name][0]) <= 0.02, `${side} ${name} ${preset[name][0]}`);
    assert.ok(closest(status.map(name => preset[name][0])) >= 9, `${side}: closest statuses ${closest(status.map(name => preset[name][0])).toFixed(1)}`);
    for (const name of status) if (name !== "red") assert.ok(distance(preset.red[0], preset[name][0]) >= 15, `${side} red vs ${name}`);
    const byColor = new Map<string, string[]>();
    for (const look of phaseLooks) {
      const color = look.hue === "muted" ? "muted" : preset[look.hue as (typeof hues)[number]][0];
      byColor.set(color, [...byColor.get(color) ?? [], look.icon]);
    }
    for (const [color, icons] of byColor) assert.equal(new Set(icons).size, icons.length, `${side} ${color}: ${icons.join(", ")}`);
  }
});

test("theme: on every theme, a readable set made from the theme's own success, warning, danger and accent colours", () => {
  const accentSlot: Record<string, string> = { "blueberry-night": "indigo", "harbor-night": "cyan", "glacier-latte": "blue", "velvet-night": "pink", "orchid-latte": "pink", "custom-default": "pink" };
  for (const [name, { theme }] of Object.entries(themes)) {
    const palette = themePalette(theme)!, c = theme.colors;
    assert.ok(palette, name);
    assert.equal(themePalette({ colors: { ...c } }), palette, `${name}: built once per theme`);
    assertReadable(name, theme, palette);
    assert.deepEqual([palette.green[0], palette.amber[0], palette.red[0]], [c.statusSuccess, c.statusWarning, c.statusDanger], name);
    const slot = hues.find(hueName => palette[hueName][0] === c.accent);
    assert.equal(slot, accentSlot[name], `${name}: the accent ${c.accent}`);
    assert.equal(new Set(hues.map(hueName => palette[hueName][0])).size, hues.length, name);
    // The theme's own warning and danger are its closest pair on Paseo's themes (7.3 dark, 8.7 light); what is made stays clear of it.
    const marks = status.map(hueName => palette[hueName][0]), own = distance(c.statusWarning, c.statusDanger);
    assert.ok(closest(marks) >= Math.min(7, own), `${name}: closest statuses ${closest(marks).toFixed(1)}`);
    assert.ok(closest(marks.filter(mark => mark !== c.statusDanger)) >= 8 && closest(marks.filter(mark => mark !== c.statusWarning)) >= 8, `${name}: the made states`);
  }
  assert.equal(themePalette({ colors: { ...paseoDark.colors, statusDanger: "rgb(200, 80, 80)" } }), null);
});

test("the colour choices are vivid, the theme's own and the presets, each preset naming its own table", () => {
  assert.deepEqual([...PALETTE_CHOICES], ["vivid", "theme", ...PRESET_IDS]);
  assert.equal(presetFor("theme"), null);
  assert.deepEqual([...PRESET_IDS], ["pastel", "earth", "colorblind", "mono"]);
  for (const id of PRESET_IDS) assert.equal(presetFor(id), id);
});

test("the sidebar badges use each preset's own amber and red, and follow the colour setting", () => {
  for (const id of PRESET_IDS) for (const dark of [true, false]) {
    const preset = presetPalette(id, dark);
    assert.deepEqual(PRESET_BADGES[id][dark ? "dark" : "light"], [preset.amber[0], preset.red[0], preset.red[1]], `${id} ${dark ? "dark" : "light"}`);
  }
  const { readFileSync } = require("node:fs") as typeof import("node:fs");
  const sidebar = readFileSync(require.resolve("../client/sidebar.tsx"), "utf8");
  assert.match(sidebar, /useSettings\(displaySettings\)/);
  assert.equal(sidebar.match(/useBadgeColors\(theme\)/g)?.length, 2);
  assert.doesNotMatch(sidebar, /from "\.\/kit"|palette-presets|theme-palette/);
  assert.match(sidebar, /return badgeColors\(theme, lastChoice\)/);
});

test("under Use Paseo theme the sidebar badges keep the theme's warning and danger only where the dashboards do, else vivid", () => {
  const { badgeColors } = require("../client/sidebar") as typeof import("../client/sidebar");
  const shades = (badge: ReturnType<typeof badgeColors>) => [badge.amber, badge.red, badge.redText];
  for (const base of [paseoDark, paseoLight]) {
    const { statusWarning, statusDanger } = base.colors;
    assert.deepEqual(shades(badgeColors(base, "theme")), [statusWarning, statusDanger, statusDanger]);
    // Colours the theme palette cannot build from: the dashboards keep vivid (themePalette is null), and so do the badges,
    // with white digits, never a colour the schedule badge's alpha suffix would make invalid.
    for (const [name, change] of [["rgb() danger", { statusDanger: "rgb(216, 132, 123)" }], ["#rgb warning", { statusWarning: "#c96" }], ["#rrggbbaa danger", { statusDanger: "#d8847bff" }],
      ["named warning", { statusWarning: "orange" }], ["oklch() success", { statusSuccess: "oklch(0.7 0.1 150)" }], ["hsl() raised surface", { surface1: "hsl(160 6% 12%)" }]] as const) {
      const theme: PluginTheme = { colors: { ...base.colors, ...change } }, badge = badgeColors(theme, "theme"), label = `${isDarkTheme(base) ? "dark" : "light"} ${name}`;
      assert.equal(themePalette(theme), null, label);
      assert.deepEqual(shades(badge), shades(badgeColors(theme, "vivid")), label);
      assert.equal(badge.ink(badge.red), "#ffffff", label);
    }
  }
  // On every known theme, every choice gives `#rrggbb` shades, and `theme` the theme's own exactly when its palette is built.
  for (const [id, { theme }] of Object.entries(themes)) for (const choice of PALETTE_CHOICES) {
    const badge = badgeColors(theme, choice);
    for (const color of shades(badge)) assert.match(color, /^#[0-9a-f]{6}$/i, `${id} ${choice}`);
    if (choice === "theme") assert.equal(badge.red === theme.colors.statusDanger, themePalette(theme) !== null, id);
  }
});

test("every board view, and the attention popover, draws with the palette the display setting picks", () => {
  const { readFileSync } = require("node:fs") as typeof import("node:fs");
  const chunk = readFileSync(require.resolve("../ui-chunk.client.tsx"), "utf8");
  assert.match(chunk, /theme=\{usePaletteTheme\(props\.theme\)\}/);
  for (const id of ["observatory", "archives", "\"schedule-runs\"", "\"workspace-observatory\"", "\"agent-inspector\"", "\"attention-popover\""])
    assert.match(chunk, new RegExp(`${id.replace(/"/g, "\\\"")}: themed\\(`), id);
});
