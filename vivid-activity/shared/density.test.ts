import { describe, expect, it } from "vitest";
import { densityMetrics, STREAM_ROW_GAP } from "./density";

/** What the app puts between two rows that replaced tool calls or thoughts: Paseo 0.22 and earlier, and Paseo 0.23. */
const HOST_GAPS = [["Paseo 0.22", STREAM_ROW_GAP], ["Paseo 0.23", 0]] as const;
const DENSITIES = ["compact", "standard"] as const;

describe.each(HOST_GAPS)("row density on %s", (_, hostGap) => {
  const metricsOf = (density: "compact" | "standard", compactLayout: boolean, native?: boolean) => densityMetrics(density, compactLayout, native, hostGap);
  const gap = (metrics: ReturnType<typeof densityMetrics>) => hostGap + metrics.marginTop + metrics.marginBottom;

  it("leaves 4px between rows in 紧凑 and keeps the 0.3.0-local.1 spacing in 标准", () => {
    for (const phone of [false, true]) {
      expect(gap(metricsOf("compact", phone))).toBe(4);
      expect(gap(metricsOf("standard", phone))).toBe(10);
    }
    expect(metricsOf("standard", true)).toMatchObject({ rowMinHeight: 32, rowPaddingVertical: 3, tile: 20 });
    expect(metricsOf("standard", false).rowMinHeight).toBe(30);
  });

  it("makes compact rows shorter: phone 42 → 34px per row, desktop 40 → 28px", () => {
    const pitch = (density: "compact" | "standard", phone: boolean) => metricsOf(density, phone).rowMinHeight + gap(metricsOf(density, phone));
    expect(pitch("standard", true)).toBe(42);
    expect(pitch("compact", true)).toBe(34);
    expect(pitch("standard", false)).toBe(40);
    expect(pitch("compact", false)).toBe(28);
  });

  it("gives the native live tail the same visual gap as any other row", () => {
    for (const density of DENSITIES) {
      const metrics = metricsOf(density, true);
      // The tail gets no host gap; its own top margin plus the previous row's bottom margin is the gap.
      expect(metrics.tailMarginTop + metrics.marginBottom).toBe(gap(metrics));
    }
  });

  it("keeps the last row clear of the turn footer (13px below it) and pulls into the neighbours only by empty edge", () => {
    for (const density of DENSITIES) {
      const metrics = metricsOf(density, true);
      expect(13 + metrics.marginBottom).toBeGreaterThanOrEqual(7);
      // The tile is centred: what a clipping native cell could cut stays inside the row's empty edge.
      expect(-metrics.marginTop).toBeLessThanOrEqual((metrics.rowMinHeight - metrics.tile) / 2);
    }
    // A native tablet (wide layout, native list) keeps the taller compact row too.
    expect(metricsOf("compact", false, true).rowMinHeight).toBe(30);
    expect(metricsOf("compact", false, false).rowMinHeight).toBe(24);
  });

  it("never touches a neighbour the app spaces differently", () => {
    // Next to a work row the plugin does not draw, a reply, and a prompt or an appended row, which bring no margin of their own.
    const neighbours = hostGap === 0 ? [0, 4, 16] : [16];
    for (const density of DENSITIES) for (const phone of [false, true]) {
      const { marginTop, marginBottom } = metricsOf(density, phone);
      for (const host of neighbours) expect(host + Math.min(marginTop, marginBottom)).toBeGreaterThan(0);
      // The turn-time row keeps its margins for the 16px gap on both versions.
      const appended = densityMetrics(density, phone);
      expect(STREAM_ROW_GAP + marginBottom + appended.marginTop).toBeGreaterThanOrEqual(4);
    }
  });

  it("returns stable objects so memoised styles survive re-renders", () => {
    expect(metricsOf("compact", true)).toBe(metricsOf("compact", true));
  });
});

describe("row density margins", () => {
  it("pulls rows together where the app leaves 16px, and brings the whole gap where it leaves none", () => {
    const margins = (density: "compact" | "standard", hostGap?: number) => {
      const { marginTop, marginBottom } = densityMetrics(density, false, false, hostGap);
      return [marginTop, marginBottom];
    };
    expect([margins("compact", STREAM_ROW_GAP), margins("standard", STREAM_ROW_GAP)]).toEqual([[-6, -6], [-3, -3]]);
    expect([margins("compact", 0), margins("standard", 0)]).toEqual([[2, 2], [5, 5]]);
    // Appended rows (turn-time) and the settings preview pass no gap: 16px.
    expect([margins("compact"), margins("standard")]).toEqual([[-6, -6], [-3, -3]]);
  });
});
