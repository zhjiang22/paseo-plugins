import type { Density } from "./settings";

/**
 * 本地补丁：行密度与行距。
 *
 * 行距的来源（Paseo 0.11.1 `agent-stream/view.tsx`、`spacing.ts`）：每条时间线条目都包在 `StreamItemWrapper` 里，
 * 外边距 `marginBottom = getGapBetweenStreamItems(上, 下)`。Paseo 自己的工具行、思考行、任务行之间是 0；
 * 最后一条、或下面挂着本轮页脚时也是 0。插件行的间距随 App 版本不同，插件改不了，只能用自己的外边距补足或抵消：
 *
 * - Paseo 0.22 及以前：插件行与任何邻居之间一律 16px。
 * - Paseo 0.23 起（getpaseo/paseo#14879）：替换了工具、思考、任务行的插件行算「工具序列」，与其他工作行之间是 0，
 *   与 Agent 回复之间 4px，与用户消息和其他行之间仍是 16px；用 `timeline.append` 加的行（本轮时刻）仍一律 16px。
 */
export const STREAM_ROW_GAP = 16;

export interface DensityMetrics {
  dense: boolean;
  /** Half of the visual gap that the host gap leaves to the row; negative when the host gap is wider. */
  marginTop: number;
  /** The other half; when negative, small enough to keep clear of the turn footer (13px below the last row → 7px). */
  marginBottom: number;
  /** Native inverted timeline: the live tail row gets no host gap, so it brings its own (same visual gap as between rows). */
  tailMarginTop: number;
  rowMinHeight: number;
  rowPaddingVertical: number;
  tile: number;
  gap: number;
  lineHeight: number;
  /** Header padding of the non-vivid palettes. */
  plainPaddingVertical: number;
}

const cache = new Map<string, DensityMetrics>();

/**
 * Visual gap between two rows: hostGap + marginTop + marginBottom → compact 4px, standard 10px. Stable objects per input.
 * `native`: the phone/tablet app, whose list cells may clip children at their bounds; rows there stay tall enough that the
 * negative margins only reach into their own empty edge.
 * `hostGap`: what the app puts between this row and another one like it (client/density.ts `useRowMetrics`).
 */
export function densityMetrics(density: Density, compactLayout: boolean, native = compactLayout, hostGap = STREAM_ROW_GAP): DensityMetrics {
  const id = `${density}|${compactLayout}|${native}|${hostGap}`;
  let metrics = cache.get(id);
  if (!metrics) cache.set(id, (metrics = computeMetrics(density, compactLayout, native, hostGap)));
  return metrics;
}

function computeMetrics(density: Density, compactLayout: boolean, native: boolean, hostGap: number): DensityMetrics {
  const dense = density === "compact";
  // Symmetric, and when negative no deeper than the row's own empty edge (tile/text slack), so a native list cell that
  // clips its children at the cell bounds cuts only whitespace. 16px → -6 / -3, 0px → 2 / 5.
  const margin = ((dense ? 4 : 10) - hostGap) / 2;
  return {
    dense,
    marginTop: margin,
    marginBottom: margin,
    tailMarginTop: hostGap + margin,
    rowMinHeight: dense ? (compactLayout || native ? 30 : 24) : compactLayout ? 32 : 30,
    rowPaddingVertical: dense ? 1 : 3,
    tile: dense ? 18 : 20,
    gap: compactLayout ? (dense ? 5 : 6) : dense ? 7 : 8,
    lineHeight: dense ? 16 : 18,
    plainPaddingVertical: dense ? 0 : 2,
  };
}

