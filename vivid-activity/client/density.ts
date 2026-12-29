import { useAgent, useSettings, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { useEffect } from "react";
import type { StepStatus } from "../shared/fold";
import { densityMetrics, STREAM_ROW_GAP, type DensityMetrics } from "../shared/density";
import { activitySettings, DEFAULT_DENSITY, type Density } from "../shared/settings";
import { foldRuntime } from "./fold-runtime";

export { densityMetrics, type DensityMetrics } from "../shared/density";

/** Props of a row that replaced a tool call or a thought. `openScreen`: Paseo 0.23 and later (see `useRowMetrics`). */
export type WorkRowProps<Data> = PluginTimelineItemProps<Data> & { openScreen?: unknown };

export function useDensity(): Density {
  const settings = useSettings(activitySettings);
  return settings.status === "ready" ? settings.values.density : DEFAULT_DENSITY;
}

/**
 * A timeline row's metrics. A row that replaced a tool call or a thought must pass its `openScreen` prop: the gap around
 * it belongs to the app (not the daemon), which gives no version, but every build with 0.23's 0px gap also passes
 * `openScreen` to timeline rows ("Undefined on older apps" in the SDK), and no build without it does. A row added with
 * `timeline.append` leaves it out: it gets 16px on every version.
 */
export function useRowMetrics(layout: PluginTimelineItemProps["layout"], openScreen?: unknown): DensityMetrics {
  return densityMetrics(useDensity(), layout.compact, layout.platform !== "web", openScreen ? 0 : STREAM_ROW_GAP);
}

/**
 * Keeps the agent's fold index alive while one of its rows is on screen, feeds it the Agent's running state, and tells it
 * about this row (a new row or a changed state makes it read the timeline again).
 */
export function useFoldRow(agentId: string, key: string | undefined, status: StepStatus | undefined, timestamp: Date): void {
  const running = useAgent(agentId, (agent) => agent.status === "running");
  useEffect(() => {
    foldRuntime.acquire(agentId);
    return () => foldRuntime.release(agentId);
  }, [agentId]);
  useEffect(() => {
    if (running !== null) foldRuntime.setRunning(agentId, running);
  }, [agentId, running]);
  const at = timestamp.getTime();
  useEffect(() => {
    if (key) foldRuntime.noteRow(agentId, key, status, at);
  }, [agentId, key, status, at]);
}
