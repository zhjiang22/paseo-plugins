import { outgoingMessage, ledgerInput } from "../client/send-check";
import { deferredSendContracts } from "../shared/deferred-rpc";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import zh from "../shared/locales/zh-CN.json";
import en from "../shared/locales/en.json";
import ko from "../shared/locales/ko.json";
import zhTW from "../shared/locales/zh-TW.json";
import kitZh from "../shared/locales/kit/zh-CN.json";
import kitEn from "../shared/locales/kit/en.json";
import { auditCatalogs, findMessageIds, findUntranslated } from "../server/i18n-audit";
import { assembleCatalog, bindTranslator, catalogIds, createTranslator, currentLanguage, lookup, placeholdersOf, type Catalog } from "../shared/i18n";
import { t } from "../shared/text";
import { BUILTIN_CATALOGS } from "../server/locales";
import { createLocaleService } from "../server/i18n-server";
import { quotaNotice } from "../shared/stop-reason";
import { bigNumber } from "../shared/stats-view";
import { TOKEN_IMPORT_LIMITS, tokenTruncationNotice } from "../shared/tokens";

const root = join(__dirname, "..");
const useChinese = () => bindTranslator(createTranslator("zh-CN", [zh, kitZh]));
// All runtime lookups currently name concrete IDs; list any future computed prefix here.
const dynamicPrefixes: readonly string[] = [];

test("all built-in messages have matching IDs and placeholders and English has no CJK", () => {
  assert.deepEqual(auditCatalogs({ zh, en }), []);
});

test("every other built-in language has every message, with the placeholders English has", () => {
  // The Language screen lists a built-in language as complete (coverage 1): a missing message would show in English.
  const english = assembleCatalog([en, kitEn]), ids = catalogIds(english).sort();
  const others = Object.entries(BUILTIN_CATALOGS).filter(([code]) => code !== "zh-CN" && code !== "en").map(([code, layers]) => [code, assembleCatalog(layers)] as const);
  assert.deepEqual(others.map(([code]) => code).sort(), ["ko", "ru", "zh-TW"]);
  assert.deepEqual(auditCatalogs({ zh: assembleCatalog([zh, kitZh]), en: english, others: Object.fromEntries(others) }), []);
  for (const [code, catalog] of others) {
    assert.deepEqual(catalogIds(catalog).sort(), ids, `${code} lacks or adds messages`);
    // auditCatalogs only rejects a placeholder English lacks; a dropped one loses its value.
    assert.deepEqual(ids.filter(id => placeholdersOf(lookup(catalog, id)!).join() !== placeholdersOf(lookup(english, id)!).join()), [], `${code} placeholders differ from English`);
  }
});

test("text the interface matches on keeps matching in every built-in language", () => {
  for (const [code, layers] of Object.entries(BUILTIN_CATALOGS)) {
    const say = createTranslator(code, layers).t;
    // client/session-list.tsx: a repeated-failure signal is the red pill when it starts with secondarySessionList.failed.
    const failed = say("secondarySessionList.failed");
    assert.ok(say("coreDashboard.failedTimes", { value1: 3 }).startsWith(failed), `${code}: coreDashboard.failedTimes must start with secondarySessionList.failed`);
    assert.ok(!say("coreDashboard.noRecentUpdates").startsWith(failed), `${code}: coreDashboard.noRecentUpdates must not`);
    // client/handover-sheet.tsx: the toast is a warning when its note starts with coreHandoverSheet.message.
    const warning = say("coreHandoverSheet.message");
    assert.ok(say("coreHandoverSheet.couldNotCancelTheOriginalSessionS").startsWith(warning), `${code}: the failed cancel must start with coreHandoverSheet.message`);
    assert.ok(!say("coreHandoverSheet.theOriginalSessionSContinuationWasCanceled").startsWith(warning), `${code}: the canceled note must not`);
  }
});

test("bridge errors reworded for a resume or a read state swap whole words in every built-in language", () => {
  // server/resume.ts and server/read-state.ts replace the subtask wording of a bridge error (serverProviderSubagents) with their own.
  const pairs = [["serverResume.m017", "serverResume.m018"], ["serverResume.m021", "serverResume.m022"], ["serverResume.m026", "serverResume.m027"], ["serverResume.m030", "serverResume.m031"],
    ["serverResume.m036", "serverResume.m037"], ["serverResume.m044", "serverResume.m045"], ["serverReadState.m031", "serverReadState.m032"]] as const;
  // Scripts that separate words; a match glued to a letter of its own script is part of a longer word ("подзадача" in "подзадачами").
  const script = (char: string | undefined) => char ? ["Latin", "Cyrillic", "Hangul"].find(name => new RegExp(`\\p{Script=${name}}`, "u").test(char)) : undefined;
  for (const [code, layers] of Object.entries(BUILTIN_CATALOGS)) {
    const say = createTranslator(code, layers).t;
    const errors = ["m001", "m002", "m003", "m004", "m005", "m006"].map(name => say(`serverProviderSubagents.${name}`));
    for (const [from, to] of pairs) {
      const words = say(from);
      assert.ok(words.trim() && say(to).trim(), `${code}: ${from} and ${to} must not be empty`);
      for (const error of errors) for (let at = error.indexOf(words); at >= 0; at = error.indexOf(words, at + words.length)) {
        const before = script(error[at - 1]), after = script(error[at + words.length]);
        assert.ok(!(before && before === script(words[0])) && !(after && after === script(words.at(-1))), `${code}: ${from} "${words}" is part of a longer word in "${error}"`);
      }
    }
  }
});

test("all remaining CJK source literals document their data role", () => {
  assert.deepEqual(findUntranslated(root), []);
});

test("catalog messages are used and named source IDs exist", () => {
  const ids = catalogIds(zh), named = findMessageIds(root, zh);
  assert.deepEqual([...named].filter(id => !ids.includes(id)), []);
  assert.deepEqual(ids.filter(id => !named.has(id) && !dynamicPrefixes.some(prefix => id.startsWith(prefix))), []);
});

test("English registration, language screen and kit controls render together", () => {
  bindTranslator(createTranslator("en", [en, kitEn]));
  try {
    assert.equal(t("boot.screenTitle"), "Agent Observatory");
    assert.equal(t("boot.archivesTitle"), "Archived sessions");
    assert.equal(t("boot.schedulesTitle"), "Scheduled runs");
    assert.equal(t("boot.openAttention"), "View sessions that need attention");
    assert.equal(t("language.description"), "Track progress, results, usage, and scheduled runs for all agents.");
    assert.equal(createTranslator("en", [en, kitEn]).t("kitLanguage.title"), "Language");
  } finally { useChinese(); }
});

test("Chinese quota parsing is data and still works in an English interface", () => {
  const now = Date.parse("2026-10-15T12:00:00Z");
  useChinese();
  const expected = quotaNotice("额度已用尽，请稍后重试", "error", now, "UTC");
  assert.ok(expected, "Chinese quota notices must still be recognized");
  bindTranslator(createTranslator("en", [en, kitEn]));
  try { assert.deepEqual(quotaNotice("额度已用尽，请稍后重试", "error", now, "UTC"), expected); }
  finally { useChinese(); }
});

test("the plugin locale service supports custom coverage, invalid placeholders, English fallback and restart", async () => {
  const home = await mkdtemp(join(tmpdir(), "obs-i18n-"));
  const handlers = new Map<string, (input: any) => Promise<any>>();
  let values = { language: "auto" };
  const listeners = new Set<(state: unknown) => void>();
  const host = {
    registerSettings: () => ({ read: async () => ({ status: "ready", values }), subscribe(listener: (state: unknown) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; } }),
    handle(contract: { name: string }, callback: (input: any) => Promise<any>) { handlers.set(contract.name, callback); },
  } as unknown as PluginServerContext;
  let service = createLocaleService(host, { pluginId: "agent-observatory", builtins: BUILTIN_CATALOGS, home });
  const call = (name: string, input: unknown) => handlers.get(name)!(input);
  try {
    await service.ready;
    assert.equal(currentLanguage(), "en");
    const folder = join(home, "plugin-data", "agent-observatory", "locales");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "ja.json"), JSON.stringify({ $meta: { name: "日本語" }, boot: { screenTitle: "エージェント観測台", archivesTitle: "{invalid}" } }));
    const list = await call("i18n.languages", { device: "en-US" });
    const builtInKorean = list.languages.find((language: { code: string }) => language.code === "ko");
    assert.equal(builtInKorean.builtIn, true);
    assert.equal(builtInKorean.coverage, 1);
    assert.deepEqual(builtInKorean.issues, []);
    const japanese = list.languages.find((language: { code: string }) => language.code === "ja");
    assert.ok(japanese.coverage > 0 && japanese.coverage < 1);
    assert.ok(japanese.issues.some((issue: { code: string; detail?: string }) => issue.code === "badPlaceholder" && issue.detail?.includes("invalid")));
    values = { language: "ja" };
    for (const listener of listeners) listener({ status: "ready", values });
    const first = await call("i18n.catalog", { device: "en-US", part: 0 });
    let text = first.text;
    for (let part = 1; part < first.parts; part++) text += (await call("i18n.catalog", { device: "en-US", hash: first.hash, part })).text;
    const translated = createTranslator("ja", [JSON.parse(text) as Catalog]);
    assert.equal(translated.t("boot.screenTitle"), "エージェント観測台");
    assert.equal(translated.t("boot.archivesTitle"), "Archived sessions");
    service.dispose();
    service = createLocaleService(host, { pluginId: "agent-observatory", builtins: BUILTIN_CATALOGS, home });
    await service.ready;
    assert.equal(service.language(), "ja");
    assert.equal((await call("i18n.catalog", { device: "en-US", part: 0 })).language, "ja");
    values = { language: "auto" };
    for (const listener of listeners) listener({ status: "ready", values });
    assert.equal((await call("i18n.catalog", { device: "ko-KR", part: 0 })).language, "ko");
    // A Traditional Chinese device gets Traditional Chinese, every other Chinese device Simplified.
    for (const [device, language] of [["zh-Hant-TW", "zh-TW"], ["zh-TW", "zh-TW"], ["zh-HK", "zh-TW"], ["zh-Hans-HK", "zh-CN"], ["zh-Hans-TW", "zh-CN"], ["zh-Hans-CN", "zh-CN"], ["zh", "zh-CN"]] as const) assert.equal((await call("i18n.catalog", { device, part: 0 })).language, language, device);
    // The user's own zh-TW.json wins entry by entry; what it leaves out stays built in.
    await writeFile(join(folder, "zh-TW.json"), JSON.stringify({ boot: { screenTitle: "自訂標題" } }));
    await call("i18n.languages", { device: "zh-TW" });
    const own = await call("i18n.catalog", { device: "zh-TW", part: 0 });
    let merged = own.text;
    for (let part = 1; part < own.parts; part++) merged += (await call("i18n.catalog", { device: "zh-TW", hash: own.hash, part })).text;
    const mine = createTranslator("zh-TW", [JSON.parse(merged) as Catalog]);
    assert.deepEqual([mine.t("boot.screenTitle"), mine.t("boot.archivesTitle")], ["自訂標題", "已封存的對話"]);
  } finally { service.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); useChinese(); }
});

test("Korean registration, language screen and kit controls render together", () => {
  bindTranslator(createTranslator("ko", [ko]));
  try {
    assert.equal(t("boot.screenTitle"), "Agent Observatory");
    assert.equal(t("boot.archivesTitle"), "보관된 세션");
    assert.equal(t("boot.schedulesTitle"), "예약 실행");
    assert.equal(createTranslator("ko", [ko]).t("kitLanguage.title"), "언어");
  } finally { useChinese(); }
});


test("Traditional Chinese counts large numbers in 萬 and 億", () => {
  bindTranslator(createTranslator("zh-TW", [zhTW]));
  try {
    assert.equal(t("boot.screenTitle"), "Agent 觀測台");
    assert.deepEqual([9_999, 12_345, 1_230_000, 250_000_000].map(bigNumber), ["9,999", "1.2萬", "123萬", "2.5億"]);
    assert.match(tokenTruncationNotice({ files: true, bytes: false, index: false, scan: false }, TOKEN_IMPORT_LIMITS)!, /超過 2 萬個/);
    // The unit is the catalog's: a user file with K and M, or one that leaves these messages in English, must not read ten times too small.
    for (const layers of [[{ sharedStatsView: { m001: "{value1}K", m002: "{value1}M" }, sharedTokens: { m001: "{value1}K " } }, zhTW], [en, kitEn]]) for (const code of ["zh-TW", "zh-HK"]) {
      bindTranslator(createTranslator(code, layers));
      assert.deepEqual([9_999, 12_345, 250_000_000].map(value => bigNumber(value).toUpperCase()), ["10K", "12.3K", "250M"], code);
      assert.match(tokenTruncationNotice({ files: true, bytes: false, index: false, scan: false }, TOKEN_IMPORT_LIMITS)!, /20 ?K/i);
    }
    bindTranslator(createTranslator("zh-TW", [{ sharedStatsView: { m002: "{value1}M" } }, zhTW]));
    assert.deepEqual([12_345, 250_000_000].map(bigNumber), ["1.2萬", "250M"], "each message by its own unit");
  } finally { useChinese(); }
});

test("user language message nouns longer than ten characters reach the send contract unchanged", () => {
  bindTranslator(createTranslator("de", [{ secondarySendCheck: { message: "Eingabeaufforderung" } }, en, kitEn]));
  try {
    const message = outgoingMessage("test-agent", "Continue");
    const input = deferredSendContracts("observatory").send.input.parse({ agentId: message.agentId, ...ledgerInput(message), what: message.what, consent: null });
    assert.equal(input.what, "Eingabeaufforderung");
  } finally { useChinese(); }
});
