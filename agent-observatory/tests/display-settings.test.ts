import assert from "node:assert/strict";
import test from "node:test";
import { DISPLAY_DEFAULTS, displaySettings, QUOTA_PERCENT_MODES } from "../shared/display-settings";
import { PALETTE_CHOICES } from "../shared/palette-choice";

test("the running detail progress bar is on unless it was turned off", () => {
  assert.deepEqual(displaySettings.schema.parse({}), { runningBar: true, palette: "vivid", quotaPercent: "used" });
  assert.deepEqual(displaySettings.schema.parse({ runningBar: false }), { runningBar: false, palette: "vivid", quotaPercent: "used" });
  assert.deepEqual(DISPLAY_DEFAULTS, { runningBar: true, palette: "vivid", quotaPercent: "used" });
});

test("vivid stays the default; every colour choice saves, and an unknown or dropped one reads as vivid", () => {
  assert.deepEqual(displaySettings.schema.parse({ runningBar: true }), DISPLAY_DEFAULTS);
  for (const palette of PALETTE_CHOICES) assert.equal(displaySettings.schema.parse({ palette }).palette, palette);
  for (const old of ["auto", "soft", "lagoon", "neon"]) assert.equal(displaySettings.schema.parse({ palette: old }).palette, "vivid", old);
});

test("quota percentage (issue #51): used stays the default, remaining saves, and anything else reads as used", () => {
  assert.deepEqual([...QUOTA_PERCENT_MODES], ["used", "remaining"]);
  assert.equal(DISPLAY_DEFAULTS.quotaPercent, "used");
  for (const quotaPercent of QUOTA_PERCENT_MODES) assert.equal(displaySettings.schema.parse({ quotaPercent }).quotaPercent, quotaPercent);
  // A value a later version might save, a typo, or another type: the default, never a failed read of the whole setting.
  for (const odd of ["left", "Remaining", "", 0, true, null, ["remaining"]]) assert.equal(displaySettings.schema.parse({ quotaPercent: odd }).quotaPercent, "used", JSON.stringify(odd));
  // An unknown quota value leaves the other choices alone.
  assert.deepEqual(displaySettings.schema.parse({ runningBar: false, palette: "earth", quotaPercent: "left" }), { runningBar: false, palette: "earth", quotaPercent: "used" });
});

test("quota percentage is saved with the host setting: a file from before it existed reads as used, and the choice survives a round trip", () => {
  // display.json as 2.21 wrote it: no quotaPercent. The other choices are kept and the percentage is the used share, as before.
  const before = JSON.parse(JSON.stringify({ runningBar: false, palette: "mono" }));
  assert.deepEqual(displaySettings.schema.parse(before), { runningBar: false, palette: "mono", quotaPercent: "used" });
  // Saved from one device (the settings write the whole object back) and read on another: every choice comes back as saved.
  for (const saved of [{ runningBar: true, palette: "vivid", quotaPercent: "remaining" }, { runningBar: false, palette: "colorblind", quotaPercent: "remaining" }, { runningBar: true, palette: "theme", quotaPercent: "used" }] as const) {
    const stored = JSON.stringify(displaySettings.schema.parse(saved));
    assert.deepEqual(displaySettings.schema.parse(JSON.parse(stored)), saved, stored);
  }
  // The definition the host registers and the clients read is the same one, at the same version (a new key with a default needs no migration).
  assert.equal(displaySettings.id, "display"); assert.equal(displaySettings.scope, "host"); assert.equal(displaySettings.version, 1);
});
