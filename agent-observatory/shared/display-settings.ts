import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { PALETTE_CHOICES } from "./palette-choice";

/**
 * How the Quota card and the board's quota chip state a window's share: the part used (the default, as before), or the
 * part left, always said to be what is left ("58% left"). The bar, its pace marker, the chart, forecasts, colours and
 * alarms measure use either way.
 */
export const QUOTA_PERCENT_MODES = ["used", "remaining"] as const;
export type QuotaPercentMode = typeof QUOTA_PERCENT_MODES[number];

/**
 * Display-only switches of the observatory, saved as the host setting `display`
 * (`$PASEO_HOME/plugin-settings/agent-observatory/display.json`) so every device shows the same thing.
 * `runningBar`: the thin bar that sweeps across the top of a running session's detail. On unless turned off, so an update
 * never hides it by surprise; the status pill and timer stay either way.
 * `palette`: the colours of states, categories and charts. `vivid` (the default) is the plugin's own bright set, or a preset
 * by name (`shared/palette-choice.ts`). A choice this version does not know (one saved by a later version, or a preset
 * that was dropped) reads as `vivid`.
 * `quotaPercent`: `used` (the default) or `remaining` (QUOTA_PERCENT_MODES). A file saved before it existed, or a value this
 * version does not know, reads as `used`.
 */
export const displaySettings = defineSettings({
  id: "display",
  scope: "host",
  version: 1,
  schema: z.object({ runningBar: z.boolean().default(true), palette: z.enum(PALETTE_CHOICES).catch("vivid").default("vivid"),
    quotaPercent: z.enum(QUOTA_PERCENT_MODES).catch("used").default("used") }),
});
export type DisplaySettings = z.output<typeof displaySettings.schema>;
export const DISPLAY_DEFAULTS: DisplaySettings = { runningBar: true, palette: "vivid", quotaPercent: "used" };
