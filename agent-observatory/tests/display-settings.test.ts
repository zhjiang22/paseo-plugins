import assert from "node:assert/strict";
import test from "node:test";
import { DISPLAY_DEFAULTS, displaySettings } from "../shared/display-settings";
import { PALETTE_CHOICES } from "../shared/palette-choice";

test("the running detail progress bar is on unless it was turned off", () => {
  assert.deepEqual(displaySettings.schema.parse({}), { runningBar: true, palette: "vivid" });
  assert.deepEqual(displaySettings.schema.parse({ runningBar: false }), { runningBar: false, palette: "vivid" });
  assert.deepEqual(DISPLAY_DEFAULTS, { runningBar: true, palette: "vivid" });
});

test("vivid stays the default; every colour choice saves, and an unknown or dropped one reads as vivid", () => {
  assert.deepEqual(displaySettings.schema.parse({ runningBar: true }), DISPLAY_DEFAULTS);
  for (const palette of PALETTE_CHOICES) assert.equal(displaySettings.schema.parse({ palette }).palette, palette);
  for (const old of ["auto", "soft", "lagoon", "neon"]) assert.equal(displaySettings.schema.parse({ palette: old }).palette, "vivid", old);
});
