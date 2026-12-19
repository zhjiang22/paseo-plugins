import { test } from "node:test";
import assert from "node:assert/strict";
import { findSvgIconProblem } from "@getpaseo/plugin";
import { IM_LOGO_SVG } from "../client/logo.ts";

// Paseo validates inline PluginSvgIcon markup when the client contribution
// registers; an invalid document silently renders nothing.
test("侧栏/命令中心 logo 是宿主可接受的自包含 SVG", () => {
  assert.equal(findSvgIconProblem(IM_LOGO_SVG), null);
  assert.match(IM_LOGO_SVG, /\bviewBox="0 0 512 512"/);
  assert.match(IM_LOGO_SVG, /id="paseoImTile"/);
});
