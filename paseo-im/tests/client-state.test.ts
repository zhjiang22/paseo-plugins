import assert from "node:assert/strict";
import { test } from "node:test";
import type { Connection, Target } from "../shared/config.ts";
import { imSettings } from "../shared/settings.ts";
import { CHANNEL_LIST } from "../shared/channels.ts";
import {
  connectionDraftSnapshot,
  reconcileSavedConnection,
  stableStringify,
} from "../client/connection-state.ts";
import { missingRequiredFields, orderChannelsByConnection, summarizeConnections } from "../client/channel-list.ts";
import {
  clearSettingsFormDraft,
  readSettingsFormDraft,
  writeSettingsFormDraft,
  type SettingsFormDraft,
} from "../client/settings-draft-store.ts";
import {
  NUMERIC_FIELDS,
  applySettingsDraft,
  dirtySettingsFields,
  isNumericDraftDirty,
  sameSettingsValues,
  validateSettingsDrafts,
  type NumericKey,
} from "../client/settings-diff.ts";

test("settings draft：脏字段判断与仅覆盖编辑字段的 payload", () => {
  assert.equal(isNumericDraftDirty("30", 30, 30), false);
  assert.equal(isNumericDraftDirty(" 30 ", 30, 30), false);
  assert.equal(isNumericDraftDirty("31", 30, 31), true);
  assert.equal(isNumericDraftDirty("", 30, undefined), true);
  assert.equal(isNumericDraftDirty("abc", 30, undefined), true);

  const base = imSettings.schema.parse({});
  const onlyDownload = applySettingsDraft(base, ["imageMaxDownloadMb"], { imageMaxDownloadMb: 42, imageMaxSingleMb: 99 }, base.busyMode);
  assert.equal(onlyDownload.imageMaxDownloadMb, 42);
  assert.equal(onlyDownload.imageMaxSingleMb, base.imageMaxSingleMb, "non-dirty field keeps loaded base value");
  assert.equal(onlyDownload.busyMode, base.busyMode);

  const withBusy = applySettingsDraft(base, [], {}, "steer");
  assert.equal(withBusy.busyMode, "steer");
  assert.equal(withBusy.imageMaxDownloadMb, base.imageMaxDownloadMb);
  assert.equal(sameSettingsValues(base, { ...base }), true);
  assert.equal(sameSettingsValues(base, withBusy), false);
  assert.equal(sameSettingsValues(base, { ...base, imageMaxCount: base.imageMaxCount + 1 }), false);
});

test("connection-state：stableStringify 与保存响应核对", () => {
  const left = { b: 1, a: { y: 2, x: [1, 2] }, skip: undefined };
  const right = { a: { x: [1, 2], y: 2 }, b: 1 };
  assert.equal(stableStringify(left), stableStringify(right));

  const saved = {
    id: "00000000-0000-4000-8000-000000000000",
    channel: "telegram",
    name: "trimmed-name",
    enabled: true,
    target: null,
    bindings: { "conv:1": { kind: "agent", agentId: "agent-a2", sharedHistory: false } },
    policy: {
      groupAdmission: "approval",
      directMessages: "operators",
      groupUsers: "operators",
      operators: ["u1"],
      invocation: "mentions",
    },
    revision: 7,
    createdAt: "2026-12-18T00:00:00.000Z",
  } as unknown as Connection;

  const reconciled = reconcileSavedConnection(saved);
  assert.equal(reconciled.name, "trimmed-name");
  assert.equal(reconciled.revision, 7);
  assert.deepEqual(reconciled.bindings, saved.bindings);
  assert.equal(
    reconciled.snapshot,
    connectionDraftSnapshot({
      name: saved.name,
      enabled: saved.enabled,
      target: saved.target,
      bindings: saved.bindings as Record<string, Target>,
      policy: saved.policy,
    }),
  );
});

test("settings validation：空值/非数字/非整数/范围与边界", () => {
  const base = imSettings.schema.parse({});
  const makeDrafts = () =>
    Object.fromEntries(NUMERIC_FIELDS.map((field) => [field.key, String(base[field.key])])) as Record<NumericKey, string>;
  const clean = validateSettingsDrafts(makeDrafts());
  assert.equal(clean.hasErrors, false);
  assert.deepEqual(clean.errors, {});
  assert.equal(clean.parsed.imageMaxDownloadMb, base.imageMaxDownloadMb);
  assert.equal(clean.parsed.attachmentTtlHours, base.attachmentTtlHours);

  const drafts = makeDrafts();
  drafts.imageMaxDownloadMb = "";
  drafts.imageMaxSingleMb = "abc";
  drafts.imageMaxCount = "1.5";
  drafts.imageMaxTotalMb = "0";
  drafts.attachmentTtlHours = "-1";
  drafts.deferTimeoutMinutes = "720";
  const result = validateSettingsDrafts(drafts);
  assert.equal(result.hasErrors, true);
  assert.deepEqual(result.errors.imageMaxDownloadMb, { code: "invalidNumber" });
  assert.deepEqual(result.errors.imageMaxSingleMb, { code: "invalidNumber" });
  assert.deepEqual(result.errors.imageMaxCount, { code: "notInteger" });
  assert.deepEqual(result.errors.imageMaxTotalMb, { code: "outOfRange", min: 1, max: 100 });
  assert.equal(result.parsed.attachmentTtlHours, -1);
  assert.equal(result.parsed.deferTimeoutMinutes, 720);
});

test("settings schema parity：客户端每项边界均与 shared/settings.ts 一致", () => {
  const base = imSettings.schema.parse({});
  for (const field of NUMERIC_FIELDS) {
    assert.equal(imSettings.schema.safeParse({ ...base, [field.key]: field.min }).success, true, `${field.key} min`);
    assert.equal(imSettings.schema.safeParse({ ...base, [field.key]: field.max }).success, true, `${field.key} max`);
    assert.equal(imSettings.schema.safeParse({ ...base, [field.key]: field.min - 1 }).success, false, `${field.key} below min`);
    assert.equal(imSettings.schema.safeParse({ ...base, [field.key]: field.max + 1 }).success, false, `${field.key} above max`);
    const fractional = field.min + 0.5;
    assert.equal(
      imSettings.schema.safeParse({ ...base, [field.key]: fractional }).success,
      !field.integer,
      `${field.key} integer parity`,
    );
  }
});

test("settings dirty：仅标记编辑字段并区分 busyMode", () => {
  const base = imSettings.schema.parse({});
  const drafts = Object.fromEntries(NUMERIC_FIELDS.map((field) => [field.key, String(base[field.key])])) as Record<NumericKey, string>;
  const validation = validateSettingsDrafts(drafts);
  assert.deepEqual(dirtySettingsFields(base, drafts, validation.parsed, base.busyMode), {
    numeric: [],
    busy: false,
    dirty: false,
  });
  drafts.imageMaxDownloadMb = "31";
  drafts.imageMaxSingleMb = "";
  const changed = validateSettingsDrafts(drafts);
  assert.deepEqual(dirtySettingsFields(base, drafts, changed.parsed, base.busyMode), {
    numeric: ["imageMaxDownloadMb", "imageMaxSingleMb"],
    busy: false,
    dirty: true,
  });
  assert.equal(dirtySettingsFields(base, drafts, changed.parsed, "steer").busy, true);
});

test("channel-list：连接摘要、已接入优先排序、必填校验", () => {
  const entries = [
    { channel: "slack", connections: [] },
    { channel: "telegram", connections: [{}, {}] },
    { channel: "discord", connections: [{}] },
  ];
  assert.deepEqual(summarizeConnections(entries), { connections: 3, channels: 2 });
  const ordered = orderChannelsByConnection(CHANNEL_LIST, entries).map((spec) => spec.id);
  assert.equal(ordered.length, CHANNEL_LIST.length);
  assert.deepEqual(ordered.slice(0, 2), ["telegram", "discord"]);
  assert.equal(new Set(ordered).size, CHANNEL_LIST.length);

  const telegram = CHANNEL_LIST.find((spec) => spec.id === "telegram")!;
  assert.deepEqual(missingRequiredFields(telegram, {}).map((field) => field.key), ["botToken"]);
  assert.deepEqual(missingRequiredFields(telegram, { botToken: "   " }).map((field) => field.key), ["botToken"]);
  assert.deepEqual(missingRequiredFields(telegram, { botToken: "token-abc" }), []);
});

test("settings draft store：写入/读取/清理并按 host 隔离", () => {
  clearSettingsFormDraft();
  assert.equal(readSettingsFormDraft("host-a"), null);
  const base = imSettings.schema.parse({});
  const draft = {
    base: { values: base, revision: "rev-1" },
    drafts: { imageMaxDownloadMb: "31" },
    busyMode: "queue" as const,
    conflict: false,
  } as unknown as SettingsFormDraft;
  writeSettingsFormDraft("host-a", draft);
  assert.deepEqual(readSettingsFormDraft("host-a"), draft);
  assert.equal(readSettingsFormDraft("host-b"), null);
  writeSettingsFormDraft("host-b", { ...draft, drafts: { ...draft.drafts, imageMaxDownloadMb: "32" } });
  assert.equal(readSettingsFormDraft("host-a")?.drafts.imageMaxDownloadMb, "31");
  assert.equal(readSettingsFormDraft("host-b")?.drafts.imageMaxDownloadMb, "32");
  clearSettingsFormDraft("host-a");
  assert.equal(readSettingsFormDraft("host-a"), null);
  assert.equal(readSettingsFormDraft("host-b")?.drafts.imageMaxDownloadMb, "32");
  clearSettingsFormDraft();
  assert.equal(readSettingsFormDraft("host-b"), null);
});
