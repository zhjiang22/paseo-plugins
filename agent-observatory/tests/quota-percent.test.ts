import assert from "node:assert/strict";
import Module from "node:module";
import test from "node:test";
import { createElement, type ReactElement } from "react";
import { bindTranslator, createTranslator } from "../shared/i18n";
import { BUILTIN_CATALOGS } from "../server/locales";
import { quotaChipSummary, quotaForecastText, quotaPercent, tightestQuota, type QuotaAccount, type QuotaSnapshot, type QuotaWindow } from "../shared/quota";
import type { DisplaySettings } from "../shared/display-settings";
import type { PluginTheme } from "@getpaseo/plugin";
import zh from "../shared/locales/zh-CN.json";
import kitZh from "../shared/locales/kit/zh-CN.json";

// 额度百分比 (issue #51): the Quota card and the 看板 chip can say what is left of each window instead of what is used.

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const T0 = Date.parse("2026-12-08T12:00:00.000Z");
const iso = (at: number) => new Date(at).toISOString();
const useChinese = () => bindTranslator(createTranslator("zh-CN", [zh, kitZh]));
function inLanguage<T>(code: string, run: () => T): T {
  bindTranslator(createTranslator(code, BUILTIN_CATALOGS[code as keyof typeof BUILTIN_CATALOGS]));
  try { return run(); } finally { useChinese(); }
}

const window = (patch: Partial<QuotaWindow>): QuotaWindow => ({ id: "five_hour", label: "5 小时", summary: true, usedPct: 42, resetsAt: iso(T0 + 2 * HOUR), durationMs: 5 * HOUR, pace: 0.6,
  ahead: false, state: "live", forecast: null, tone: "ok", alarm: false, history: [[T0 - 30 * MIN, 30, false], [T0 - 10 * MIN, 42, false]], span: [T0 - 3 * HOUR, T0 + 2 * HOUR], ...patch });
const account = (windows: QuotaWindow[], patch: Partial<QuotaAccount> = {}): QuotaAccount => ({ key: "claude:k", provider: "claude", name: "Claude", hint: null, plan: "Max", status: "available",
  readingAt: iso(T0 - 2 * MIN), stale: false, windows, ...patch });
/** Every kind of window the card draws: racing to run out, a weekly projection, over 100 % and out, idle, without a value, and past its reset. */
const windows = (): QuotaWindow[] => [
  window({ id: "five_hour", usedPct: 69.4, pace: 0.7, tone: "ok", forecast: { kind: "exhaust", at: iso(T0 + 54 * MIN), method: "rate" }, alarm: true }),
  window({ id: "weekly", label: "每周", usedPct: 41.5, durationMs: 7 * DAY, pace: 0.57, forecast: { kind: "projected", pct: 73.5, method: "pace" }, resetsAt: iso(T0 + 3 * DAY), span: [T0 - 4 * DAY, T0 + 3 * DAY] }),
  window({ id: "weekly_model_opus", label: "每周 · Opus", summary: false, usedPct: 104.6, durationMs: 7 * DAY, pace: 0.57, ahead: true, tone: "danger", forecast: { kind: "exhausted" }, alarm: true,
    resetsAt: iso(T0 + 3 * DAY), span: [T0 - 4 * DAY, T0 + 3 * DAY] }),
  window({ id: "86400s", label: "1 天", usedPct: 0.4, durationMs: DAY, pace: 0.2, forecast: { kind: "idle" } }),
  window({ id: "monthly", label: "每月", usedPct: null, durationMs: null, pace: null, tone: "neutral", forecast: null, history: [] }),
  window({ id: "code_review:five_hour", label: "Code review · 5 小时", usedPct: 88, tone: "warning", resetsAt: iso(T0 - MIN), state: "reset", forecast: null }),
];

test("used mode is the rounded used share exactly as before: over 100 stays over 100, and no second value", () => {
  for (const used of [0, 0.4, 0.5, 1.49, 41.5, 42, 42.4999, 69.4, 99.4, 99.5, 100, 104.6, 250, 1000]) {
    const share = quotaPercent(used, "used")!;
    assert.equal(share.text, `${Math.round(used)}%`, String(used));
    assert.deepEqual(share.parts, [{ text: `${Math.round(used)}%`, param: "value" }]);
    assert.equal(share.detail, null);
    assert.equal(share.used, Math.round(used));
  }
});

test("remaining mode is 100 minus the shown used share: the two always add up to 100, never below 0 or above 100", () => {
  // Every tenth of a point from 0 to 100: what is left and what is used, as shown, add up to 100.
  for (let tenth = 0; tenth <= 1000; tenth++) {
    const used = tenth / 10, share = quotaPercent(used, "remaining")!;
    assert.equal(share.used + share.left, 100, String(used));
    assert.equal(share.used, quotaPercent(used, "used")!.used, "the same used share as used mode");
    assert.equal(share.text, `剩余 ${share.left}%`);
    assert.equal(share.detail, `剩余 ${share.left}%，已用 ${share.used}%`);
  }
  // Rounding is the used share's: 41.5 % used shows 42 % used, so 58 % left (not 58.5 rounded up to 59).
  assert.deepEqual([41.5, 0.5, 0.4, 99.4, 99.5].map(used => quotaPercent(used, "remaining")!.left), [58, 99, 100, 1, 0]);
  // Over 100 % used: nothing is left, and the tooltip still says how far over it went.
  for (const used of [100.4, 100.5, 104.6, 1000]) {
    const share = quotaPercent(used, "remaining")!;
    assert.equal(share.left, 0); assert.equal(share.text, "剩余 0%");
    assert.equal(share.detail, `剩余 0%，已用 ${Math.round(used)}%`);
  }
  // Below 0 never comes from the schema; it would still be capped at 100.
  assert.equal(quotaPercent(-3, "remaining")!.left, 100);
});

test("a window without a value is unknown either way, never 0 % used or 100 % left", () => {
  for (const mode of ["used", "remaining"] as const) for (const missing of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY]) assert.equal(quotaPercent(missing, mode), null, `${mode} ${missing}`);
});

test("remaining always says it is what is left, in every built-in language: never a bare number that could be read as used", () => {
  const expected: Record<string, [text: string, detail: string]> = {
    en: ["58% left", "58% left, 42% used"], "zh-CN": ["剩余 58%", "剩余 58%，已用 42%"], ru: ["осталось 58%", "осталось 58%, использовано 42%"], ko: ["58% 남음", "58% 남음, 42% 사용"],
    "zh-TW": ["剩餘 58%", "剩餘 58%，已用 42%"],
  };
  assert.deepEqual(Object.keys(BUILTIN_CATALOGS).sort(), Object.keys(expected).sort());
  for (const [code, [text, detail]] of Object.entries(expected)) inLanguage(code, () => {
    const share = quotaPercent(41.5, "remaining")!;
    assert.equal(share.text, text, code); assert.equal(share.detail, detail, code);
    // One piece is the number; the others are the words, and there are words.
    assert.deepEqual(share.parts.filter(part => part.param).map(part => part.text), ["58%"], code);
    assert.ok(share.parts.some(part => !part.param && part.text.trim()), code);
    // Used mode has no words to add, in any language.
    assert.equal(quotaPercent(41.5, "used")!.text, "42%", code);
  });
});

test("forecasts measure use in both modes; only the projection at the reset is put as what it leaves", () => {
  const all = windows(), reading = { at: T0 - 2 * MIN, current: true };
  for (const each of all) {
    const used = quotaForecastText(each, T0, reading), left = quotaForecastText(each, T0, reading, "remaining");
    // The default is used mode, word for word.
    assert.deepEqual(quotaForecastText(each, T0, reading, "used"), used, each.id);
    if (each.forecast?.kind === "projected") continue;
    assert.deepEqual(left, used, `${each.id}: exhaustion, idle, exhausted and reset lines are the same`);
  }
  const weekly = all.find(each => each.id === "weekly")!;
  assert.deepEqual(quotaForecastText(weekly, T0, reading), { text: "按本周节奏，重置时约 74%", kind: "calm", icon: "TrendingUp" });
  assert.deepEqual(quotaForecastText(weekly, T0, reading, "remaining"), { text: "按本周节奏，重置时约剩 26%", kind: "calm", icon: "TrendingUp" });
  // Its warning is still decided by the projected use (90 % or more), and a projection over 100 leaves 0 %.
  const high = { ...weekly, forecast: { kind: "projected" as const, pct: 92.6, method: "pace" as const } };
  assert.deepEqual(quotaForecastText(high, T0, reading, "remaining"), { text: "按本周节奏，重置时约剩 7%", kind: "warning", icon: "TrendingUp" });
  assert.equal(quotaForecastText({ ...weekly, forecast: { kind: "projected", pct: 100.4, method: "rate" } }, T0, reading, "remaining")!.text, "按当前速度，重置时约剩 0%");
  // An older reading's projection keeps saying which reading it came from.
  assert.equal(quotaForecastText(weekly, T0, { at: T0 - 40 * MIN, current: false }, "remaining")!.text, `据 ${new Date(T0 - 40 * MIN).getHours().toString().padStart(2, "0")}:${new Date(T0 - 40 * MIN).getMinutes().toString().padStart(2, "0")} 的读数，按本周节奏，重置时约剩 26%`);
  inLanguage("en", () => assert.equal(quotaForecastText(weekly, T0, reading, "remaining")!.text, "At this week's pace, about 26% left at reset"));
});

test("the 看板 chip: the default is exactly as before; remaining changes the words only, never which window, its tone, alarm or tail", () => {
  const all = windows(), snapshot: Pick<QuotaSnapshot, "accounts"> = { accounts: [account(all)] };
  // Out of quota and forecast to run out both alarm: the shorter window, whichever way the number is put.
  assert.equal(tightestQuota(snapshot, T0)!.window.id, "five_hour");
  const pick = { account: snapshot.accounts[0]!, window: all.find(each => each.id === "weekly_model_opus")!, stale: false };
  const used = quotaChipSummary(pick, 1, T0), left = quotaChipSummary(pick, 1, T0, "remaining");
  assert.deepEqual(quotaChipSummary(pick, 1, T0, "used"), used);
  // The default, as 2.21 showed it.
  assert.equal(used.value, "105%"); assert.equal(used.detail, null); assert.deepEqual(used.parts, [{ text: "105%", param: "value" }]);
  assert.equal(used.label, "额度 · 每周 · Opus");
  assert.match(used.accessibilityLabel, /^额度 · 每周 · Opus已用 105%，已用完，.+ 重置$/);
  // Remaining: what is left, both shares in the label, everything else the same.
  assert.equal(left.value, "剩余 0%"); assert.equal(left.detail, "剩余 0%，已用 105%");
  assert.match(left.accessibilityLabel, /^额度 · 每周 · Opus：剩余 0%，已用 105%，已用完，.+ 重置$/);
  const { value: _v1, parts: _p1, detail: _d1, accessibilityLabel: _a1, ...usedRest } = used, { value: _v2, parts: _p2, detail: _d2, accessibilityLabel: _a2, ...leftRest } = left;
  assert.deepEqual(leftRest, usedRest);
  // Several accounts, a window racing to run out, and a stale reading.
  const racing = window({ usedPct: 41.5, forecast: { kind: "exhaust", at: iso(T0 + 54 * MIN), method: "rate" }, alarm: true });
  const two: Pick<QuotaSnapshot, "accounts"> = { accounts: [account([racing]), account([window({ usedPct: 10 })], { key: "codex:k", provider: "codex", name: "Codex" })] };
  const chip = (mode?: "used" | "remaining") => quotaChipSummary(tightestQuota(two, T0)!, 2, T0, mode);
  assert.equal(chip().value, "42%"); assert.match(chip().accessibilityLabel, /^Claude · 5 小时已用 42%，按当前速度 .+ 用完$/);
  assert.equal(chip("remaining").value, "剩余 58%"); assert.match(chip("remaining").accessibilityLabel, /^Claude · 5 小时：剩余 58%，已用 42%，按当前速度 .+ 用完$/);
  assert.deepEqual(chip("remaining").tail, chip().tail); assert.equal(chip("remaining").alarm, true); assert.equal(chip("remaining").tone, chip().tone);
  const old = { ...tightestQuota(two, T0)!, stale: true };
  assert.match(quotaChipSummary(old, 2, T0).accessibilityLabel, /^Claude · 5 小时已用 42%，读数 .+，不是当前读数$/);
  assert.match(quotaChipSummary(old, 2, T0, "remaining").accessibilityLabel, /^Claude · 5 小时：剩余 58%，已用 42%，读数 .+，不是当前读数$/);
  assert.deepEqual(quotaChipSummary(old, 2, T0, "remaining").tail, quotaChipSummary(old, 2, T0).tail);
  inLanguage("en", () => {
    assert.equal(chip("remaining").value, "58% left");
    assert.match(chip("remaining").accessibilityLabel, /^Claude · 5 小时: 58% left, 42% used, At the current rate, exhausted by .+$/);
  });
});

// ---- The card and the chip as drawn, with the host's setting stubbed ----

const loader = Module as unknown as { _resolveFilename(request: string, ...rest: unknown[]): string; _cache: Record<string, unknown> };
const web = require("react-native-web");
type Settings = { status: "loading" } | { status: "ready"; revision: string; values: Partial<DisplaySettings>; saving: boolean; saveError: string | null; save(values: DisplaySettings, revision: string): Promise<boolean> };
let settings: Settings = { status: "loading" };
const saves: Array<{ values: DisplaySettings; revision: string }> = [];
const ready = (values: Partial<DisplaySettings>, revision = "r1"): Settings => ({ status: "ready", revision, values, saving: false, saveError: null, async save(next, at) { saves.push({ values: next, revision: at }); return true; } });
const selects: Array<{ label: string; value: string; options: readonly { label: string; value: string }[]; disabled?: boolean; onValueChange(value: string): void }> = [];
const stubs: Record<string, unknown> = {
  "react-native": web,
  "@getpaseo/plugin/client/react-native": { Icon: ({ name }: { name: string }) => createElement("i", { "data-icon": name }), Modal: Object.assign(() => null, { Content: () => null }), ScrollView: web.ScrollView, TextInput: web.TextInput },
  "@getpaseo/plugin/client": { useSettings: () => settings, usePaseo: () => ({}), useRpc: () => async () => ({}) },
  "@getpaseo/plugin/client/ui": {
    SettingsSection: ({ children }: { children: unknown }) => createElement("section", null, children as never), SettingsCard: ({ children }: { children: unknown }) => createElement("div", null, children as never),
    SettingsSwitch: ({ label }: { label: string }) => createElement("label", null, label),
    SettingsSelect: (props: (typeof selects)[number]) => { selects.push(props); return createElement("select", { "aria-label": props.label, value: props.value, disabled: props.disabled, onChange: () => {} }); },
  },
};
for (const [name, value] of Object.entries(stubs)) loader._cache[`\0quota-percent:${name}`] = { id: `\0quota-percent:${name}`, filename: `\0quota-percent:${name}`, loaded: true, exports: value };
const resolveFilename = loader._resolveFilename;
loader._resolveFilename = function (request, ...rest) { return request in stubs ? `\0quota-percent:${request}` : resolveFilename.call(this, request, ...rest); };
const { renderToStaticMarkup } = require("react-dom/server") as { renderToStaticMarkup(element: ReactElement): string };
const { QuotaCard, QuotaChip } = require("../client/quota-card") as typeof import("../client/quota-card");
const { DisplaySettingsSection } = require("../client/display-settings") as typeof import("../client/display-settings");
// Paseo's dark theme, as preview/themes.js has it.
const theme: PluginTheme = { colors: { surface0: "#181B1A", surface1: "#1E2120", surface2: "#272A29", border: "#252B2A", foreground: "#fafafa", foregroundMuted: "#A1A5A4", accent: "#20744A", accentForeground: "#ffffff",
  statusSuccess: "#6cb17b", statusWarning: "#c09664", statusDanger: "#d8847b" } };
const snapshot = (): QuotaSnapshot => ({ generatedAt: iso(T0), readAt: iso(T0 - 2 * MIN), error: null, refreshing: false,
  accounts: [account(windows()), account([window({ usedPct: 12, forecast: { kind: "idle" } })], { key: "codex:k", provider: "codex", name: "Codex", plan: "plus" })] });
const card = () => renderToStaticMarkup(createElement(QuotaCard, { theme, data: snapshot(), loading: false }));
const chip = () => renderToStaticMarkup(createElement(QuotaChip, { theme, quota: snapshot(), onPress: () => {} }));
const text = (markup: string) => markup.replace(/<[^>]+>/g, "|").replace(/\|+/g, "|");
/** Each progress bar as drawn: its label and value, the width of its fill and where its pace marker stands. */
const bars = (markup: string) => markup.split(/(?=<div aria-label="[^"]*" role="progressbar")/).slice(1).map(chunk => {
  const bar = chunk.slice(0, chunk.indexOf('<div dir="auto"')), head = /^<div aria-label="([^"]+)" role="progressbar"[^>]*aria-valuenow="(\d+)"/.exec(bar);
  return [head?.[1], head?.[2], /width:(\d+(?:\.\d+)?)%/.exec(bar)?.[1] ?? "no fill", /left:(\d+(?:\.\d+)?)%/.exec(bar)?.[1] ?? "no marker"].join(" ");
});

test("drawn with the default (or before the setting is read, or from a file without it), the card and the chip are the used shares, no tooltip", t => {
  t.mock.method(Date, "now", () => T0);
  settings = { status: "loading" };
  const loading = { card: card(), chip: chip() };
  for (const state of [ready({ runningBar: true, palette: "vivid", quotaPercent: "used" }), ready({ runningBar: false, palette: "mono" }), ready({ quotaPercent: "left" as never })]) {
    settings = state;
    assert.equal(card(), loading.card); assert.equal(chip(), loading.chip);
  }
  const shown = text(loading.card);
  for (const value of ["|69%|", "|42%|", "|105%|", "|0%|", "|—|", "|88%|", "|12%|"]) assert.ok(shown.includes(value), value);
  assert.ok(shown.includes("按本周节奏，重置时约 74%"));
  assert.doesNotMatch(loading.card + loading.chip, /剩余|title=/);
  assert.match(loading.chip, /aria-label="Claude · 5 小时已用 69%，按当前速度 [^"]+ 用完"/);
  assert.ok(text(loading.chip).includes("|69%|"));
});

test("drawn in remaining mode: what is left with both shares in its label; the bars, pace markers, colours and alarms are the used ones", t => {
  t.mock.method(Date, "now", () => T0);
  settings = ready({ quotaPercent: "used" });
  const used = { card: card(), chip: chip() };
  settings = ready({ runningBar: true, palette: "vivid", quotaPercent: "remaining" });
  const left = { card: card(), chip: chip() };
  const shown = text(left.card);
  for (const [remaining, usedShare] of [[31, 69], [58, 42], [0, 105], [100, 0], [12, 88], [88, 12]]) {
    assert.ok(shown.includes(`|剩余 |${remaining}%|`), `${remaining}`);
    assert.ok(left.card.includes(`aria-label="剩余 ${remaining}%，已用 ${usedShare}%"`), `${remaining} label`);
  }
  // The window without a value stays unknown.
  assert.ok(shown.includes("|—|"));
  assert.ok(shown.includes("按本周节奏，重置时约剩 26%")); assert.ok(!shown.includes("重置时约 74%"));
  // Same bars: label, aria-valuenow and fill width per window, in the same order.
  assert.equal(bars(used.card).length, 7);
  assert.deepEqual(bars(left.card), bars(used.card));
  // The words change; the tile colours, borders and pulses do not.
  const look = (markup: string) => [...markup.matchAll(/(?:border-color|background-color|background-image):[^;"]+/g)].map(match => match[0]).join("\n");
  assert.equal(look(left.card), look(used.card));
  assert.equal(look(left.chip), look(used.chip));
  assert.ok(text(left.chip).includes("|剩余 |31%|"));
  assert.match(left.chip, /aria-label="Claude · 5 小时：剩余 31%，已用 69%，按当前速度 [^"]+ 用完"/);
  // While a later read is on its way (or fails), the card keeps what the last read said instead of flashing the used share.
  settings = { status: "loading" };
  assert.equal(card(), left.card); assert.equal(chip(), left.chip);
  settings = ready({ quotaPercent: "used" });
  assert.equal(card(), used.card);
});

test("the 显示 setting: 已用（默认） first, a pick saves the whole setting at the revision it was read, and nothing saves while saving", () => {
  selects.length = 0; saves.length = 0;
  settings = ready({ runningBar: false, palette: "mono", quotaPercent: "used" }, "r7");
  renderToStaticMarkup(createElement(DisplaySettingsSection, { theme }));
  const select = selects.find(each => each.label === "额度百分比")!;
  assert.ok(select, "a select named 额度百分比");
  assert.equal(select.value, "used"); assert.equal(select.disabled, false);
  assert.deepEqual(select.options, [{ value: "used", label: "已用（默认）" }, { value: "remaining", label: "剩余" }]);
  select.onValueChange("remaining");
  assert.deepEqual(saves, [{ values: { runningBar: false, palette: "mono", quotaPercent: "remaining" }, revision: "r7" }]);
  // Shown as saved, on this device and any other that reads the host setting.
  selects.length = 0;
  settings = ready({ runningBar: false, palette: "mono", quotaPercent: "remaining" }, "r8");
  renderToStaticMarkup(createElement(DisplaySettingsSection, { theme }));
  assert.equal(selects.find(each => each.label === "额度百分比")!.value, "remaining");
  // While a save is in flight, or before the setting is read, it cannot be changed.
  for (const state of [{ ...ready({ runningBar: true, palette: "vivid", quotaPercent: "remaining" }), saving: true }, { status: "loading" } as const]) {
    selects.length = 0; settings = state;
    renderToStaticMarkup(createElement(DisplaySettingsSection, { theme }));
    assert.equal(selects.find(each => each.label === "额度百分比")!.disabled, true);
  }
  settings = { status: "loading" };
});
