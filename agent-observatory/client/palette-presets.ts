/**
 * The four presets' colours, kept by hand: a dark and a light set each, as `solid/text` hex pairs per hue. Each set
 * follows its preset's rule (shared/palette-choice.ts), and tests/palette-presets.test.ts holds every one to the
 * guarantees: text 4.5:1 on surface0/1/2 and marks 3:1 on surface0/1 (amber 2.6:1 on surface1) on all fifteen known
 * themes, the seven states apart (and, for colorblind, apart under simulated colour blindness; for mono, greys with
 * colour only for the four status meanings). Change a value here, then run the tests; if you change amber or red, copy
 * them to PRESET_BADGES in shared/palette-choice.ts (a test compares the two).
 */
import type { Hue, KitPalette } from "./kit";
import type { PresetId } from "../shared/palette-choice";

/** `solid/text` per hue, in this order. */
const HUES: readonly Hue[] = ["blue", "sky", "cyan", "teal", "green", "lime", "amber", "orange", "red", "pink", "fuchsia", "violet", "indigo", "gray"];
const TABLE: Record<`${PresetId}-${"dark" | "light"}`, string> = {
  "pastel-dark": "A7C4FF/A7C4FF 90CDF1/90CDF1 8AD9E7/8AD9E7 6ABBB7/6ABBB7 8FC898/8FC898 C3DC9B/C3DC9B FFE9B5/FFE9B5 EAB084/EAB084 D58487/DC8B8D FFC3E3/FFC3E3 DCAADE/DCAADE A493D0/A998D5 A8ACE3/A8ACE3 A9ABAF/A9ABAF",
  "pastel-light": "5679BB/4264A5 4D8EB6/296B91 438BA2/226D84 37968C/007269 338D6B/0F7354 78904B/566D26 9E9144/72650E B3704A/94552E A03F40/A03F40 C06F8F/994C6D A367A1/8B5089 875A9A/805394 6061A1/5E5F9E 7E8084/636569",
  "earth-dark": "6691B4/7AA6C9 9DC5D7/9DC5D7 8CBBBE/8CBBBE 72A594/78AC9B 93BF90/93BF90 B8BE79/B8BE79 FFD988/FFD988 E89D6E/E89D6E CA6E5D/E68875 FFBCC8/FFBCC8 D2A0BB/D2A0BB C09DC5/C09DC5 9694B6/9F9EC0 AAA39D/AAA39D",
  "earth-light": "264A6C/264A6C 5B8192/456A7B 507E80/3F6C6F 316354/316354 4F6E36/4E6E36 767A2D/666919 AD8C28/7C6200 A15A17/99530A 852919/852919 BB7483/945160 905B79/895573 79537E/79537E 3B385B/3B385B 736E67/6A645E",
  "colorblind-dark": "0775B5/4EA8EB 57B4E9/57B4E9 88CCEE/88CCEE 52B7A5/52B7A5 009E73/32B589 999932/A5A641 F0E442/F0E442 E69F00/E69F00 D55E01/F97F38 CC79A7/DB87B5 AE489C/E67BD2 B8A7FF/B8A7FF 6763CC/9696FF 8C8C8C/A1A1A1",
  "colorblind-light": "005586/005586 2F8FC4/006B9B 3492B7/006D8F 3C9689/047266 118462/007354 7A7A22/696804 A69000/746500 A26A00/8C5B00 973F00/973F00 C8689E/A04479 AA4499/A23C91 715CC6/6A54BC 332288/332288 6E6E6E/656565",
  "mono-dark": "64A1EE/67A4F1 BABABA/BABABA 808080/A1A1A1 929292/A1A1A1 63D18F/63D18F DEDEDE/DEDEDE FFC758/FFC758 F2F2F2/F2F2F2 EF5E61/FF7676 CACACA/CACACA AEAEAE/AEAEAE 9E9E9E/A1A1A1 777777/A1A1A1 898989/A1A1A1",
  "mono-light": "2460B7/2460B7 3D3D3D/3D3D3D 6C6C6C/656565 5D5D5D/5D5D5D 007E46/007441 222222/222222 BB7E00/8A5C00 161616/161616 C2272D/C1272D 303030/303030 484848/484848 525252/525252 747474/656565 666666/656565",
};
const parsed = new Map<string, KitPalette>();
/** The preset's dark or light set, parsed once, so the theme copy that carries it keeps one identity. */
export function presetPalette(id: PresetId, dark: boolean): KitPalette {
  const key = `${id}-${dark ? "dark" : "light"}` as const;
  let palette = parsed.get(key);
  if (!palette) {
    const pairs = TABLE[key].split(" ").map(pair => pair.split("/").map(hex => `#${hex}`) as [string, string]);
    palette = Object.fromEntries(HUES.map((hue, index) => [hue, pairs[index]!])) as unknown as KitPalette;
    parsed.set(key, palette);
  }
  return palette;
}
