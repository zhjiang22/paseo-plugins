import assert from "node:assert/strict";
import { test } from "node:test";
import { findSvgIconProblem } from "@getpaseo/plugin";
import { CHANNEL_LIST } from "../shared/channels.ts";
import { CHANNEL_ICON_SVGS, FALLBACK_CHANNEL_ICON, FALLBACK_CHANNEL_ICON_SIZE, channelIcon, channelIconSize, channelIconTint } from "../client/channel-icons.ts";

test("每个渠道都有宿主可接受的内联品牌 SVG", () => {
  for (const spec of CHANNEL_LIST) {
    const icon = channelIcon(spec.id, spec.icon);
    if (!(typeof icon === "object" && "svg" in icon)) assert.fail(`${spec.id} missing brand SVG`);
    const { svg } = icon;
    assert.equal(findSvgIconProblem(svg), null, `${spec.id} SVG rejected: ${findSvgIconProblem(svg)}`);
    assert.match(svg, /\bviewBox="0 0 \d+ \d+"/, `${spec.id} missing viewBox`);
  }
});

test("品牌 SVG 不含重复 id（内联多图标同页不冲突）", () => {
  const ids = new Set<string>();
  for (const svg of Object.values(CHANNEL_ICON_SVGS)) {
    for (const match of svg.matchAll(/\bid="([^"]+)"/g)) {
      const id = match[1]!;
      assert.equal(ids.has(id), false, `duplicate SVG id: ${id}`);
      ids.add(id);
    }
  }
});

test("单色图标配置品牌 tint，多色图标不设 tint", () => {
  for (const spec of CHANNEL_LIST) {
    const svg = CHANNEL_ICON_SVGS[spec.id];
    const tint = channelIconTint(spec.id);
    if (svg.includes('fill="currentColor"')) {
      assert.match(tint ?? "", /^#[0-9A-Fa-f]{6}$/, `${spec.id} currentColor glyph needs a brand tint`);
    } else {
      assert.equal(tint, undefined, `${spec.id} multi-color glyph should not override color`);
    }
  }
});

test("未知渠道回退到 Lucide 名称、默认尺寸与无 tint", () => {
  assert.equal(channelIcon("unknown-channel", "MessageSquare"), "MessageSquare");
  assert.equal(channelIcon("unknown-channel"), FALLBACK_CHANNEL_ICON);
  assert.equal(FALLBACK_CHANNEL_ICON, "MessageCircle");
  assert.equal(channelIconSize("unknown-channel"), FALLBACK_CHANNEL_ICON_SIZE);
  assert.equal(channelIconSize("unknown-channel", 22), 22);
  assert.equal(channelIconTint("unknown-channel"), undefined);
});

test("每个渠道有光学尺寸，wecom-app 与 wecom 图标可区分", () => {
  for (const spec of CHANNEL_LIST) {
    const size = channelIconSize(spec.id);
    assert.ok(Number.isInteger(size) && size >= 16 && size <= 26, `${spec.id} size out of range: ${size}`);
  }
  assert.notEqual(CHANNEL_ICON_SVGS["wecom-app"], CHANNEL_ICON_SVGS.wecom);
  assert.equal((CHANNEL_ICON_SVGS.wecom.match(/<rect\b/g) ?? []).length, 0);
  assert.equal((CHANNEL_ICON_SVGS["wecom-app"].match(/<rect\b/g) ?? []).length, 5);
  assert.equal(findSvgIconProblem(CHANNEL_ICON_SVGS["wecom-app"]), null);
});

test("原型链键不会被误判为已知渠道", () => {
  for (const key of ["toString", "constructor", "__proto__", "hasOwnProperty"]) {
    assert.equal(channelIcon(key), FALLBACK_CHANNEL_ICON, key);
    assert.equal(channelIcon(key, "MessageSquare"), "MessageSquare", key);
    assert.equal(channelIconTint(key), undefined, key);
    assert.equal(channelIconSize(key), FALLBACK_CHANNEL_ICON_SIZE, key);
  }
});
