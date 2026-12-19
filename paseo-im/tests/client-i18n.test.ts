import assert from "node:assert/strict";
import { test } from "node:test";
import { CHANNEL_LIST } from "../shared/channels.ts";
import type { Connection } from "../shared/config.ts";
import { channelCopy, imMessages, translateForLocale } from "../client/i18n.ts";
import { PAIRING_KEYS, STATUS_KEYS, pairingStatusLabel, statusText } from "../client/status.ts";

function flatten(value: unknown, prefix = "", out = new Map<string, string>()): Map<string, string> {
  assert.ok(value && typeof value === "object", `expected object at ${prefix}`);
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof entry === "string") out.set(path, entry);
    else flatten(entry, path, out);
  }
  return out;
}

function placeholders(text: string): string[] {
  return [...text.matchAll(/\{\{\s*([^},\s]+)[^}]*\}\}/g)].map((match) => match[1]!).sort();
}

test("i18n 目录：en 与 zh-CN 键与占位符一致", () => {
  const resources = imMessages.resources as { en: unknown; "zh-CN": unknown };
  const en = flatten(resources.en);
  const zh = flatten(resources["zh-CN"]);
  assert.ok(en.size > 50, `expected substantial catalog, got ${en.size}`);
  assert.deepEqual([...zh.keys()].sort(), [...en.keys()].sort());
  for (const [key, value] of en) {
    if (!key.endsWith(".placeholder")) assert.ok(value.trim(), `empty en message: ${key}`);
    if (!key.endsWith(".placeholder")) assert.ok(zh.get(key)?.trim(), `empty zh-CN message: ${key}`);
    assert.deepEqual(placeholders(zh.get(key)!), placeholders(value), `placeholder mismatch: ${key}`);
  }
  assert.equal(typeof imMessages.message("nav.commandTitle"), "object");
});

test("i18n 通道文案：12 渠道与全部字段在两种语言均有文案", () => {
  assert.equal(channelCopy("en", "feishu").title, "Feishu");
  assert.equal(channelCopy("zh-CN", "feishu").title, "飞书");
  assert.equal(channelCopy("zh", "wecom-app").title, "企业微信应用");
  assert.equal(channelCopy("en-US", "wecom-app").title, "WeCom app");
  for (const locale of ["en", "zh-CN"]) {
    for (const spec of CHANNEL_LIST) {
      const copy = channelCopy(locale, spec.id);
      assert.ok(copy.title.trim(), `${locale} ${spec.id} title`);
      assert.ok(copy.hint.trim(), `${locale} ${spec.id} hint`);
      for (const field of spec.fields) {
        const fieldCopy = copy.fields[field.key];
        assert.ok(fieldCopy, `${locale} ${spec.id} missing field ${field.key}`);
        assert.ok(fieldCopy.label.trim(), `${locale} ${spec.id}.${field.key} label`);
        assert.equal(typeof fieldCopy.placeholder, "string");
        assert.ok(copy.fields[field.key] !== undefined);
      }
    }
  }
});

test("statusText 返回可翻译状态码与 tone", () => {
  const base = {
    config: {
      channel: "telegram",
      id: "id",
      name: "n",
      enabled: true,
      target: { kind: "agent", agentId: "a", sharedHistory: false },
      bindings: {},
      policy: {
        groupAdmission: "approval",
        directMessages: "operators",
        groupUsers: "operators",
        operators: [],
        invocation: "mentions",
      },
      revision: 0,
    } as unknown as Connection,
    running: true,
    lastError: null,
    ready: true,
    pendingGroups: [],
  };
  assert.deepEqual(statusText(base), { code: "ready", tone: "ok" });
  assert.deepEqual(statusText({ ...base, config: { ...base.config, enabled: false } }), { code: "paused", tone: "idle" });
  assert.deepEqual(statusText({ ...base, lastError: "boom" }), { code: "attention", tone: "warn" });
  assert.deepEqual(statusText({ ...base, pendingGroups: [{}] }), { code: "pendingGroups", tone: "warn" });
  assert.deepEqual(statusText({ ...base, config: { ...base.config, target: null } }), { code: "noDestination", tone: "warn" });
  assert.deepEqual(statusText({ ...base, running: false }), { code: "connecting", tone: "idle" });

  const enKeys = flatten((imMessages.resources as { en: unknown }).en);
  for (const key of Object.values(STATUS_KEYS)) {
    assert.ok(enKeys.has(key), `missing status key in catalog: ${key}`);
  }
  for (const key of Object.values(PAIRING_KEYS)) {
    assert.ok(enKeys.has(key), `missing pairing key in catalog: ${key}`);
  }

  // bindings-only connections do not need a default target; precedence checks.
  const bindingsOnly = {
    ...base,
    config: {
      ...base.config,
      target: null,
      bindings: { "conv:1": { kind: "agent", agentId: "a", sharedHistory: false } },
    } as unknown as Connection,
  };
  assert.deepEqual(statusText(bindingsOnly), { code: "ready", tone: "ok" });
  assert.deepEqual(statusText({ ...base, config: { ...base.config, enabled: false }, lastError: "boom" }), {
    code: "paused",
    tone: "idle",
  });
  assert.deepEqual(statusText({ ...base, lastError: "" }), { code: "ready", tone: "ok" });
  assert.deepEqual(statusText({ ...base, pendingGroups: [{}], config: { ...base.config, target: null } }), {
    code: "pendingGroups",
    tone: "warn",
  });
});

test("pairingStatusLabel：已知状态翻译、未知状态回落与 detail 拼接", () => {
  const t = ((key: string) => {
    const en = flatten((imMessages.resources as { en: unknown }).en);
    return en.get(key) ?? key;
  }) as unknown as Parameters<typeof pairingStatusLabel>[0];
  assert.equal(pairingStatusLabel(t, "ok"), "Paired");
  assert.equal(pairingStatusLabel(t, "failed", "boom"), "Failed: boom");
  assert.equal(pairingStatusLabel(t, "none"), "Not started");
  assert.equal(pairingStatusLabel(t, "toString"), "toString");
  assert.equal(pairingStatusLabel(t, "mystery"), "mystery");
});

test("语言覆盖解析：显式 locale 与占位符插值", () => {
  assert.equal(translateForLocale("zh-CN", "language.title"), "语言");
  assert.equal(translateForLocale("en-US", "language.title"), "Language");
  assert.equal(translateForLocale("zh-CN", "settings.outOfRange", { min: 1, max: 5 }), "需在 1 到 5 之间。");
  assert.equal(translateForLocale("en", "missing.key"), "missing.key");
});


