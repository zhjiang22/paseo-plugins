import type { PluginTheme } from "@getpaseo/plugin";
import { contrast, isDarkTheme, type Hue, type KitPalette } from "./kit";

/**
 * The `theme` colour choice: a palette made from the Paseo theme's own colours. Its success, warning and danger colours
 * are green, amber and red; its accent takes the hue slot it sits nearest to, unless it would pass for one of those three;
 * muted text is grey (the accent placed on 6 of Paseo's 15 themes; tests/palette-presets.test.ts). Every other hue keeps
 * its usual angle at the lightness and chroma of the theme's status colours; the four made states (running blue, question
 * violet, unread pink, quota orange) are a little more saturated and nudged in hue and lightness until they sit as far
 * from every state as they can (on Paseo's themes ≥ 10 apart, while its own warning and danger are 7.3 apart on dark
 * themes and 8.7 on light). Every colour is then checked against the theme's own surfaces: marks 3:1
 * on surface0 and surface1 (amber 2.6:1 on surface1), text 4.5:1 on all three; a theme colour that already passes is kept
 * exactly. Built once per theme; null when a colour is not `#rrggbb`, and the observatory then keeps the vivid set.
 */
export function themePalette(theme: PluginTheme): KitPalette | null {
  const c = theme.colors, key = [c.surface0, c.surface1, c.surface2, c.foregroundMuted, c.accent, c.statusSuccess, c.statusWarning, c.statusDanger].join(" ");
  if (!built.has(key)) built.set(key, build(theme));
  return built.get(key)!;
}
const built = new Map<string, KitPalette | null>();

type Lch = readonly [lightness: number, chroma: number, hue: number];
const STATUS: readonly Hue[] = ["blue", "amber", "violet", "red", "orange", "pink", "green"];
const PROJECTS: readonly Hue[] = ["blue", "violet", "pink", "teal", "indigo", "orange", "cyan", "green"];
/** The vivid set's hue angles (OKLCH), and a lightness step per hue so neighbours differ in more than hue. */
const SLOTS: Record<Exclude<Hue, "gray">, readonly [hue: number, step: number]> = {
  red: [16, -0.04], orange: [41, 0.03], amber: [62, 0.08], lime: [132, 0.07], green: [163, 0], teal: [185, -0.03], cyan: [222, 0.05],
  sky: [242, 0.03], blue: [260, -0.02], indigo: [277, -0.07], violet: [293, -0.04], fuchsia: [322, 0.02], pink: [354, 0.05],
};
const FREE_STATES: readonly Hue[] = ["blue", "violet", "pink", "orange"];

function build(theme: PluginTheme): KitPalette | null {
  const c = theme.colors, dark = isDarkTheme(theme);
  const green = lch(c.statusSuccess), amber = lch(c.statusWarning), red = lch(c.statusDanger);
  if (!green || !amber || !red || ![c.surface0, c.surface1, c.surface2].every(isHex)) return null;
  const anchors: Record<"green" | "amber" | "red", Lch> = { green, amber, red };
  const marks = (name: Hue): readonly (readonly [string, number])[] => [[c.surface0, 3], [c.surface1, name === "amber" ? 2.6 : 3]];
  const texts: readonly (readonly [string, number])[] = [[c.surface0, 4.5], [c.surface1, 4.5], [c.surface2, 4.5]];
  const solidOf = (name: Hue, color: Lch) => fit(color, marks(name), dark), textOf = (color: Lch) => fit(color, texts, dark);
  const fixed = new Map<Hue, readonly [solid: string, text: string]>();
  for (const [name, color] of Object.entries(anchors) as [Hue, Lch][]) {
    const hex = name === "green" ? c.statusSuccess : name === "amber" ? c.statusWarning : c.statusDanger;
    fixed.set(name, [passes(hex, marks(name)) ? hex : solidOf(name, color), passes(hex, texts) ? hex : textOf(color)]);
  }
  const base: Lch = [mean(Object.values(anchors).map(color => color[0])), Math.min(0.15, Math.max(0.07, mean(Object.values(anchors).map(color => color[1])))), 0];
  // The accent, in the free slot nearest its hue, if it stays clear of the three status colours.
  const accent = lch(c.accent);
  if (accent && accent[1] >= 0.05) {
    const [slot, gap] = (Object.entries(SLOTS) as [Hue, readonly [number, number]][]).filter(([name]) => !fixed.has(name))
      .map(([name, [angle]]) => [name, Math.abs(((accent[2] - angle + 540) % 360) - 180)] as const).sort((a, b) => a[1] - b[1])[0]!;
    const solid = passes(c.accent, marks(slot)) ? c.accent : solidOf(slot, accent);
    if (gap <= 22 && [...fixed.values()].every(([mark]) => distance(mark, solid) >= 10)) fixed.set(slot, [solid, passes(c.accent, texts) ? c.accent : textOf(accent)]);
  }
  // The made states a little more saturated than the theme's own, so they part by hue rather than by going dark.
  const start = (name: Exclude<Hue, "gray">): Lch => [base[0] + SLOTS[name][1] * (dark ? 1 : -1), FREE_STATES.includes(name) ? Math.min(0.16, base[1] * 1.25) : base[1], SLOTS[name][0]];
  const state = new Map<Hue, Lch>((Object.keys(SLOTS) as Exclude<Hue, "gray">[]).filter(name => !fixed.has(name)).map(name => [name, start(name)]));
  const markOf = (name: Hue) => fixed.get(name)?.[0] ?? solidOf(name, state.get(name)!);
  // Only pairs with a made state count: the theme's own colours sit where the theme put them.
  const made = (names: readonly Hue[]) => Math.min(...names.flatMap((a, index) => names.slice(index + 1).filter(b => state.has(a) || state.has(b)).map(b => distance(markOf(a), markOf(b)))));
  const score = () => Math.min(made(STATUS), 18) + 0.3 * Math.min(made(PROJECTS), 12);
  let best = score();
  for (let pass = 0; pass < 4; pass++) {
    let improved = false;
    for (const name of FREE_STATES.filter(name => state.has(name))) {
      const origin = start(name as Exclude<Hue, "gray">);
      for (const [dl, dh] of [[-0.035, 0], [0.035, 0], [0, -6], [0, 6]] as const) {
        const now = state.get(name)!, next: Lch = [now[0] + dl, now[1], now[2] + dh];
        if ((dark ? origin[0] - next[0] : next[0] - origin[0]) > 0.06 || (dark ? next[0] - origin[0] : origin[0] - next[0]) > 0.1 || Math.abs(next[2] - origin[2]) > 18 || next[0] < 0.2 || next[0] > 0.95) continue;
        state.set(name, next);
        const value = score();
        if (value > best + 1e-6) { best = value; improved = true; } else state.set(name, now);
      }
    }
    if (!improved) break;
  }
  const muted = lch(c.foregroundMuted) ?? [base[0], 0, 0];
  const gray: readonly [string, string] = [passes(c.foregroundMuted, marks("gray")) ? c.foregroundMuted : solidOf("gray", muted), passes(c.foregroundMuted, texts) ? c.foregroundMuted : textOf(muted)];
  return Object.fromEntries([...(Object.keys(SLOTS) as Hue[]), "gray" as Hue].map(name => [name,
    name === "gray" ? gray : fixed.get(name) ?? [solidOf(name, state.get(name)!), textOf(state.get(name)!)]])) as unknown as KitPalette;
}

const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
const isHex = (color: string) => /^#[0-9a-f]{6}$/i.test(color);
const passes = (color: string, needs: readonly (readonly [string, number])[]) => isHex(color) && needs.every(([surface, ratio]) => contrast(color, surface) >= ratio);
const closest = (colors: readonly string[]) => Math.min(...colors.flatMap((a, index) => colors.slice(index + 1).map(b => distance(a, b))));

/** Lightness moved away from the background until every (surface, ratio) is met. */
function fit(color: Lch, needs: readonly (readonly [string, number])[], dark: boolean): string {
  const at = (lightness: number) => fromLch([lightness, color[1], color[2]]);
  if (passes(at(color[0]), needs)) return at(color[0]);
  let low = dark ? color[0] : 0, high = dark ? 1 : color[0];
  for (let step = 0; step < 22; step++) {
    const middle = (low + high) / 2;
    if (passes(at(middle), needs) === dark) high = middle; else low = middle;
  }
  return at(dark ? high : low);
}

// OKLab / OKLCH (Björn Ottosson), from and to sRGB hex.
const toLinear = (channel: number) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
const toGamma = (channel: number) => { const value = Math.min(1, Math.max(0, channel)); return value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055; };
function lab(color: string): readonly [number, number, number] | null {
  if (!isHex(color)) return null;
  const [r, g, b] = [1, 3, 5].map(offset => toLinear(parseInt(color.slice(offset, offset + 2), 16) / 255)) as [number, number, number];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b), m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b), s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}
function lch(color: string): Lch | null {
  const value = lab(color);
  return value ? [value[0], Math.hypot(value[1], value[2]), (Math.atan2(value[2], value[1]) * 180 / Math.PI + 360) % 360] : null;
}
/** OKLab distance ×100. */
function distance(a: string, b: string): number {
  const x = lab(a), y = lab(b);
  return x && y ? 100 * Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]) : 0;
}
function linearOf([lightness, chroma, hue]: Lch): [number, number, number] {
  const a = chroma * Math.cos(hue * Math.PI / 180), b = chroma * Math.sin(hue * Math.PI / 180);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3, m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3, s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s];
}
/** The colour, with chroma reduced until it fits in sRGB. */
function fromLch(color: Lch): string {
  const inside = (rgb: readonly number[]) => rgb.every(channel => channel >= -1e-4 && channel <= 1 + 1e-4);
  let rgb = linearOf(color);
  if (!inside(rgb)) {
    let low = 0, high = color[1];
    for (let step = 0; step < 16; step++) { const middle = (low + high) / 2; if (inside(linearOf([color[0], middle, color[2]]))) low = middle; else high = middle; }
    rgb = linearOf([color[0], low, color[2]]);
  }
  return `#${rgb.map(channel => Math.round(toGamma(channel) * 255).toString(16).padStart(2, "0")).join("").toUpperCase()}`;
}
