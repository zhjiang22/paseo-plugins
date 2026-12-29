import { followText } from "./shared/i18n";
import type { ChunkExtras } from "./client/lazy-chunk";
import { LanguageScreen } from "./client/language-screen";
import type { ComponentType } from "react";
import type { PluginAgentPanelProps, PluginClientContext, PluginScreenProps, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { ArchivedSurface, DashboardSurface, WorkspaceDashboard } from "./client/dashboard";
import { AgentInspector } from "./client/agent-inspector";
import { ScheduleSurface } from "./client/schedule-board";
import { focusScheduleRuns, scheduleScreenParams, type ScheduleFocus } from "./client/schedule-focus";
import { AttentionPopover } from "./client/attention-popover";
import { AttentionStoresContext } from "./client/attention-context";
import { CacheClockProvider } from "./client/cache-clock";
import { setChimePlayer } from "./client/alert-settings";
import { LiveSuggestContext, type LiveSuggestionSubscribe } from "./client/insight-live";
import { startInsightSuggestionRequest } from "./shared/insight-overview";
import { usePaletteTheme } from "./client/display-settings";

// Paseo freezes exports before running the module body; this declaration must be hoisted.
export default function chunk() { return { api: 1, createSurfaces }; }

function createSurfaces(client: PluginClientContext, extras?: ChunkExtras): Record<string, ComponentType<any>> {
  followText(extras?.text);
  // The settings' 试听 plays through the host, as the resident chime does.
  setChimePlayer(typeof client.playAudio === "function" ? source => client.playAudio(source) : null);
  const screens = typeof client.addScreen === "function";
  // Paseo 0.23 keeps a subscription's caller-scoped context.paseo alive; older hosts have no client.subscribe and use the RPC.
  const subscribe = (client as unknown as { subscribe?: (contract: typeof startInsightSuggestionRequest, input: any, onEvent: (job: any) => void, options?: { onClosed?: (closed: { error?: Error }) => void }) => any }).subscribe;
  const liveSuggest: LiveSuggestionSubscribe | null = typeof subscribe === "function"
    ? (input, onEvent, options) => subscribe.call(client, startInsightSuggestionRequest, input, onEvent, options)
    : null;
  const live = (Surface: ComponentType<any>): ComponentType<any> => (props: any) => <LiveSuggestContext.Provider value={liveSuggest}><Surface {...props} /></LiveSuggestContext.Provider>;
  const open = (screenId: string, params?: Record<string, string>) => { if (screens) client.openScreen(params ? { screenId, params } : { screenId }); else client.openSurface(screenId); };
  // The schedule writer and reader remain in the same chunk, including the older-host fallback.
  const openSchedules = (focus: ScheduleFocus) => { if (screens) open("schedule-runs", scheduleScreenParams(focus)); else { focusScheduleRuns(focus); client.openSurface("schedule-runs"); } };
  const Overview = (props: PluginScreenProps) => <DashboardSurface {...props} onOpenArchive={() => open("archives")} onOpenSchedules={openSchedules} />;
  const Archives = (props: PluginScreenProps) => <ArchivedSurface {...props} onOpenOverview={() => open("observatory")} onOpenSchedules={openSchedules} />;
  const Workspace = (props: PluginWorkspacePanelProps) => <WorkspaceDashboard {...props} onOpenSchedules={openSchedules} />;
  const Inspector = (props: PluginAgentPanelProps) => <AgentInspector {...props} onOpenSchedules={openSchedules} onOpenOverview={agentId => open("observatory", screens ? { agent: agentId, t: Date.now().toString(36) } : undefined)} />;
  // Each surface provides the stub's 需要处理 stores (its `attentionStores` prop) to its subtree: a detail's 知道了 re-reads the badge.
  const provide = (Surface: ComponentType<any>): ComponentType<any> => (props: any) => <LiveSuggestContext.Provider value={liveSuggest}><AttentionStoresContext.Provider value={props.attentionStores ?? null}><Surface {...props} /></AttentionStoresContext.Provider></LiveSuggestContext.Provider>;
  // 提示缓存倒计时 for the views that show sessions waiting on you (2.17): read while one of them is open.
  const clocked = (Surface: ComponentType<any>): ComponentType<any> => (props: any) => <CacheClockProvider><Surface {...props} /></CacheClockProvider>;
  // 配色 (display setting `palette`): each view hands its subtree the host theme, marked when the theme palette is on.
  const themed = (Surface: ComponentType<any>): ComponentType<any> => function ThemedSurface(props: any) { return <Surface {...props} theme={usePaletteTheme(props.theme)} />; };
  return { observatory: themed(provide(clocked(Overview))), archives: themed(provide(Archives)), "schedule-runs": themed(provide(ScheduleSurface)), "workspace-observatory": themed(provide(clocked(Workspace))),
    "agent-inspector": themed(provide(clocked(Inspector))), "attention-popover": themed(live(clocked(AttentionPopover))), language: live(LanguageScreen) };
}
