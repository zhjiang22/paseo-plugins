import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createClientI18n } from "../client/i18n-client";
import { auditCatalogs, findMessageIds, findUntranslated } from "../server/i18n-audit";
import { createLocaleService } from "../server/i18n-server";
import { bindTranslator, catalogIds, checkCatalog, createTranslator, lookup, placeholdersOf, resolveLanguage, type Catalog } from "../shared/i18n";
import { BUILTIN_CATALOGS } from "../server/locales";
import zh from "../shared/locales/zh-CN.json";
import en from "../shared/locales/en.json";
import kitZh from "../shared/locales/kit/zh-CN.json";
import kitEn from "../shared/locales/kit/en.json";
import ko from "../shared/locales/ko.json";
import kitKo from "../shared/locales/kit/ko.json";
import { formatReasoningMeta } from "../shared/presentation";
import { t } from "../shared/text";
import { instantText } from "../shared/clock";
import { foldTitle } from "../shared/fold";
import { looks } from "../shared/vivid-model";
import { noticeTextZh, readTaskNotice } from "../shared/notice";
import { readPiNotice } from "../shared/pi-notice";
import { monoFontStack } from "../shared/typography";
import { childSummaryRow } from "../server/child-summary";

const root = fileURLToPath(new URL("../", import.meta.url));
const bindEnglish = () => bindTranslator(createTranslator("en", [en, kitEn]));
afterEach(() => bindTranslator(createTranslator("zh-CN", [zh, kitZh])));
// No generated message ids: every reference should be named in source. Add specific prefixes here if needed.
const dynamicPrefixes: string[] = [];

describe("Vivid Activity language catalogs", () => {
  it("has matching ids and placeholders in English and Simplified Chinese", () => {
    expect(auditCatalogs({ zh, en })).toEqual([]);
  });
  it("matches every Korean message and placeholder to its English counterpart", () => {
    for (const [index, reference] of BUILTIN_CATALOGS.en.entries()) {
      const korean = BUILTIN_CATALOGS.ko[index]!;
      expect(catalogIds(korean).sort()).toEqual(catalogIds(reference).sort());
      for (const id of catalogIds(reference)) {
        expect(placeholdersOf(lookup(korean, id)!), id).toEqual(placeholdersOf(lookup(reference, id)!));
      }
    }
  });
  it("selects Korean for ko-KR and renders activity, counts and relative time", () => {
    const language = resolveLanguage("auto", "ko-KR", Object.keys(BUILTIN_CATALOGS));
    expect(language).toBe("ko");
    bindTranslator(createTranslator(language, BUILTIN_CATALOGS.ko));
    expect(looks.think.label).toBe("Thinking");
    expect(looks.agent.label).toBe("서브에이전트");
    expect(t("ui.expandAllLinesCharacters", { count: 1, lines: 1, characters: 5000 })).toBe("모두 펼치기(1줄, 5000자)");
    expect(foldTitle({ mode: "done", steps: 3, hidden: 3 })).toBe("3단계");
    const now = new Date(2026, 9, 12, 20).getTime();
    expect(instantText(new Date(2026, 9, 13, 5).toISOString(), now)).toBe("내일 05:00 (9시간 후)");
  });
  it("shows a font example the font field accepts, in every built-in language", () => {
    for (const [language, layers] of Object.entries(BUILTIN_CATALOGS)) {
      const hint = createTranslator(language, layers).t("settings.fontFamilyHint");
      const example = /\S*JetBrains Mono\S*, monospace/.exec(hint)?.[0] ?? "";
      expect(monoFontStack(example), `${language}: ${example}`).toBe('"JetBrains Mono", monospace');
    }
  });
  it("leaves only documented protocol/data CJK literals in source", () => {
    expect(findUntranslated(root)).toEqual([]);
  });
  it("uses every message and names only existing messages", () => {
    const ids = catalogIds(zh), used = findMessageIds(root, zh);
    expect(ids.filter((id) => !used.has(id) && !dynamicPrefixes.some((prefix) => id.startsWith(prefix)))).toEqual([]);
    expect([...used].filter((id) => !ids.includes(id))).toEqual([]);
  });
  it("renders English row words, folds and clocks", () => {
    bindEnglish();
    expect(looks.think.label).toBe("Thinking");
    expect(formatReasoningMeta(1, 1)).toBe("About 1 token");
    expect(t("ui.expandAllLinesCharacters", { count: 1, lines: 1, characters: 5000 })).toBe("Expand all (1 line, 5000 characters)");
    expect(foldTitle({ mode: "done", steps: 3, hidden: 3 })).toBe("3 steps");
    const now = new Date(2026, 9, 12, 20).getTime();
    const next = new Date(2026, 9, 13, 5).toISOString();
    expect(instantText(next, now)).toBe("Tomorrow 05:00 (in 9 hours)");
  });
  it("translates generated notices while preserving model-written subjects", () => {
    bindEnglish();
    const claude = JSON.parse(readFileSync(join(root, "test-fixtures/task-notices-0.11.1.json"), "utf8"));
    const source = claude.rows.find((entry: { name: string }) => entry.name === "agent-finished").row;
    const notice = readTaskNotice(source)!;
    expect(notice.subject).toBe("审查登录模块");
    expect(noticeTextZh(notice)).toContain('"审查登录模块"');
    expect(noticeTextZh(notice)).toMatch(/finished|completed/);
    const pi = JSON.parse(readFileSync(join(root, "test-fixtures/pi-notices-0.11.1.json"), "utf8"));
    const result = readPiNotice(pi.rows.find((entry: { name: string }) => entry.name === "bg-failed").row)!;
    expect(result.summary).toMatch(/failed/);
    expect(result.fields.some((field) => field.label === "Status")).toBe(true);
  });
  it("writes server-generated child rows in English", () => {
    bindEnglish();
    expect(childSummaryRow({ seqStart: 1, seqEnd: 1, item: { type: "reasoning", text: "User-owned thought" } as never })).toMatchObject({ t: "Thinking" });
  });
  it("uses a custom language with English fallback and reports invalid placeholders", () => {
    const checked = checkCatalog({ boot: { name: "활동", piNotice: "{unknown}" } }, en);
    expect(checked.invalid).toBe(1);
    expect(checked.issues[0]).toEqual({ code: "badPlaceholder", id: "boot.piNotice", detail: "{unknown}" });
    const custom = createTranslator("ko", [checked.catalog, en as Catalog, kitEn]);
    expect(custom.t("boot.name")).toBe("활동");
    expect(custom.t("boot.piNotice")).toBe("Pi notices");
  });
});

describe("startup text before the server answers", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  /** The language a device starts in: `intl` is what Intl reports, `browser` what the browser does. */
  const bootLanguage = (intl: string, browser?: string) => {
    vi.spyOn(Intl, "DateTimeFormat").mockReturnValue({ resolvedOptions: () => ({ locale: intl }) } as never);
    vi.stubGlobal("navigator", browser === undefined ? undefined : { language: browser });
    const client = { rpc: () => new Promise(() => undefined), paseo: {} };
    const i18n = createClientI18n(client as never, { pluginId: "boot-test", boot: { "zh-CN": { boot: zh.boot }, en: { boot: en.boot }, ko: { boot: ko.boot } } });
    const shown = { language: i18n.translator().language, plugin: t("boot.openSettings"), kit: i18n.translator().t("kitLazy.retry") };
    i18n.dispose();
    return shown;
  };
  const chinese = { language: "zh-CN", plugin: zh.boot.openSettings, kit: kitZh.kitLazy.retry };
  const english = { language: "en", plugin: en.boot.openSettings, kit: kitEn.kitLazy.retry };
  const korean = { language: "ko", plugin: "Vivid Activity 설정 열기", kit: "재시도" };
  it("follows the device's primary language", () => {
    for (const tag of ["zh", "zh-CN", "zh-TW", "zh-Hant", "zh-Hant-HK", "zh_Hans_CN"]) expect(bootLanguage(tag), tag).toEqual(chinese);
    for (const tag of ["ko", "ko-KR", "ko_KR.UTF-8"]) expect(bootLanguage(tag), tag).toEqual(korean);
    for (const tag of ["en", "en-GB", "ru-RU", "ja-JP", "kok-IN"]) expect(bootLanguage(tag), tag).toEqual(english);
    expect(bootLanguage("", "ko-KR")).toEqual(korean);
  });
  it("speaks English when the device's language is empty or malformed", () => {
    for (const tag of ["", "C", "POSIX", "-", "-ko", "k", "???"]) {
      expect(bootLanguage(tag), tag).toEqual(english);
      expect(bootLanguage("", tag), tag).toEqual(english);
    }
  });
});

it("reads a user's own ko.json as changes to the built-in Korean and keeps a saved choice of ko", async () => {
  const home = await mkdtemp(join(tmpdir(), "vivid-i18n-"));
  const base = join(home, "plugin-data/vivid-activity");
  await mkdir(join(base, "locales"), { recursive: true });
  await writeFile(join(base, "i18n-state.json"), JSON.stringify({ device: "en-US", setting: "ko" }));
  const handlers = new Map<string, (input: unknown) => Promise<any>>();
  const server = {
    handle: (contract: { name: string }, handler: (input: unknown) => Promise<any>) => { handlers.set(contract.name, handler); },
    registerSettings: () => ({ read: async () => ({ status: "ready", values: { language: "ko" } }), subscribe: () => () => undefined }),
  } as unknown as PluginServerContext;
  const catalog = async () => {
    const first = await handlers.get("i18n.catalog")!({ device: "en-US", part: 0 });
    let text = first.text;
    for (let part = 1; part < first.parts; part++) text += (await handlers.get("i18n.catalog")!({ device: "en-US", part, hash: first.hash })).text;
    return { language: first.language, catalog: JSON.parse(text) };
  };
  const korean = async () => (await handlers.get("i18n.languages")!({ device: "en-US" })).languages.filter((item: { code: string }) => item.code === "ko");
  const service = createLocaleService(server, { pluginId: "vivid-activity", builtins: BUILTIN_CATALOGS, home });
  try {
    expect(service.language()).toBe("ko"); // From the saved state, before the setting and the folder are read.
    await service.ready;
    expect((await catalog()).catalog.boot).toEqual(ko.boot);
    await writeFile(join(base, "locales/ko.json"), JSON.stringify({ $meta: { name: "내 한국어" }, boot: { name: "내 활동" }, ui: { gone: "사라진 항목" } }));
    const served = await catalog();
    expect(served.language).toBe("ko");
    expect(served.catalog.boot).toEqual({ ...ko.boot, name: "내 활동" });
    expect(served.catalog.settings).toEqual(ko.settings);
    expect(served.catalog.kitLanguage).toEqual(kitKo.kitLanguage);
    expect(await korean()).toEqual([{ code: "ko", name: "내 한국어", builtIn: true, custom: true, file: "ko.json", coverage: 1, issues: [{ code: "unknownMessage", id: "ui.gone" }] }]);
  } finally {
    await service.ready; // Its first writes are done, so nothing lands in the folder while it is removed.
    service.dispose();
    await rm(home, { recursive: true, force: true });
  }
});
