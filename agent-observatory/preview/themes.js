// Exact PluginTheme values of the Paseo 0.9 host default themes (packages/app/src/styles/theme.ts).
export const paseoLight = { colors: { surface0: "#ffffff", surface1: "#fafafa", surface2: "#f4f4f5", border: "#e4e4e7", foreground: "#1a1a1e", foregroundMuted: "#71717a", accent: "#20744A", accentForeground: "#ffffff", statusSuccess: "#3e704a", statusWarning: "#7b5d39", statusDanger: "#9d433b" } };
export const paseoDark = { colors: { surface0: "#181B1A", surface1: "#1E2120", surface2: "#272A29", border: "#252B2A", foreground: "#fafafa", foregroundMuted: "#A1A5A4", accent: "#20744A", accentForeground: "#ffffff", statusSuccess: "#6cb17b", statusWarning: "#c09664", statusDanger: "#d8847b" } };

// The twelve Terracotta Themes (this repository's claude-theme plugin), and its custom theme's default, as Paseo hands a
// contributed theme to plugins: surface0/1/2 = background/raised/control, foregroundMuted = mutedForeground,
// accentForeground = background, and Paseo's own status colours. `?theme=<id>` picks one, to check the theme palette
// (`?palette=theme`) on a theme that is not Paseo's.
const terracotta = (appearance, list) => {
  const [surface0, surface1, surface2, border, foreground, foregroundMuted, , accent] = list.split(" ").map(hex => `#${hex}`);
  const { statusSuccess, statusWarning, statusDanger } = (appearance === "dark" ? paseoDark : paseoLight).colors;
  return { appearance, colors: { surface0, surface1, surface2, border, foreground, foregroundMuted, accent, accentForeground: surface0, statusSuccess, statusWarning, statusDanger } };
};
export const terracottaThemes = {
  "charcoal-night": terracotta("dark", "1A1A1A 262626 373737 505050 FFFFFF B9B9B9 8C8C8C D77757"),
  "oat-latte": terracotta("light", "FAF9F5 F0EEE6 E8E4D7 DAD5C4 151412 64635D 737169 B54821"),
  "cocoa-night": terracotta("dark", "1D1916 2B251F 3E352E 594E44 F8F4F2 BEB8B2 928B84 D77757"),
  "blueberry-night": terracotta("dark", "181A22 222532 323647 4A4F64 F3F5FB B5B9C5 888B9A B1B9F9"),
  "sakura-latte": terracotta("light", "FFF7F8 FEE7EB FFD9E0 F7C6D0 191213 6E5D60 816A6F B4415B"),
  "matcha-latte": terracotta("light", "F6FBF4 E8F1E3 DBEAD1 C9DCBC 121511 5F655A 6C7466 B54821"),
  "harbor-night": terracotta("dark", "131B22 1B2833 273949 3D5366 F0F6FC AFBCC7 808F9B 00C7DF"),
  "glacier-latte": terracotta("light", "F5FAFF E5EFF9 D5E6F6 C1D8ED 111417 5C646B 68727C 0D6BCD"),
  "velvet-night": terracotta("dark", "1D1821 2A2331 3C3246 564A62 F7F3FB BBB5C2 918998 F27CC2"),
  "orchid-latte": terracotta("light", "FBF7FE F1EAF9 EADEF6 DDCEEC 151317 65606B 756E7B AA408D"),
  "lagoon-night": terracotta("dark", "101D1E 162A2C 213C3F 35575B EEF7F8 ADBFC1 7C9193 F4AF2D"),
  "lagoon-latte": terracotta("light", "F2FBFC E0F2F4 CDEAEE B6DDE2 101516 586668 637577 00797E"),
  "custom-default": terracotta("dark", "0E1D20 132A30 1C3D44 2F5761 EDF7FA AABFC4 799197 EF59AA"),
};
