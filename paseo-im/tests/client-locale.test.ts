import assert from "node:assert/strict";
import { test } from "node:test";
import {
  LOCALE_STORAGE_KEY,
  parseLocalePreference,
  readStoredLocalePreference,
  writeStoredLocalePreference,
  type LocaleStorage,
} from "../client/locale-preference.ts";

test("语言偏好解析与存储读取/写入", () => {
  assert.equal(parseLocalePreference(null), "auto");
  assert.equal(parseLocalePreference("bogus"), "auto");
  assert.equal(parseLocalePreference("auto"), "auto");
  assert.equal(parseLocalePreference("en"), "en");
  assert.equal(parseLocalePreference("zh-CN"), "zh-CN");

  const writes: Array<[string, string]> = [];
  const storage: LocaleStorage = {
    getItem: (key) => (key === LOCALE_STORAGE_KEY ? "zh-CN" : null),
    setItem: (key, value) => {
      writes.push([key, value]);
    },
  };
  assert.equal(readStoredLocalePreference(storage), "zh-CN");
  assert.equal(readStoredLocalePreference(undefined), "auto");
  writeStoredLocalePreference(storage, "en");
  assert.deepEqual(writes, [[LOCALE_STORAGE_KEY, "en"]]);

  const throwing: LocaleStorage = {
    getItem: () => {
      throw new Error("unavailable");
    },
    setItem: () => {
      throw new Error("unavailable");
    },
  };
  assert.equal(readStoredLocalePreference(throwing), "auto");
  assert.doesNotThrow(() => writeStoredLocalePreference(throwing, "zh-CN"));
});
