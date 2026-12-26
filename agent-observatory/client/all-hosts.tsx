import { t } from "../shared/text";
import { memo, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { FlatList, Icon } from "@getpaseo/plugin/client/react-native";
import { remoteHostIds, type AllHosts, type HostCard, type HostInput, type HostPhase, type HostRow } from "../shared/all-hosts";
import { reasonLine } from "../shared/attention";
import type { DashboardGroup } from "../shared/dashboard-model";
import { createHostDirectories } from "./host-directories";
import { hostClient } from "./hosts";
import { retainDirectory } from "./use-observatory";
import { ChipBar, EmptyState, HueDot, MetaLine, Skeleton, aria, control, fontSize, hairline, hueFor, radius, space } from "./kit";
import { GroupHeader, agentTimeLabel, groupTitles } from "./session-list";
import { LiveTimer, PhaseTag, Spinner, StatusGlyph, activePhases, hueColor, loudPhases, phaseOf, phases, tint, tintAlpha } from "./status";
import { providerLine } from "./ui";

type Paseo = ReturnType<typeof hostClient>;
const RETRY_MS = 10_000;

/**
 * Other hosts' agent lists while 所有主机 is shown (issue #37): one live directory per host the app is connected to, read
 * through the app's own connection (Paseo `getPaseoClient`), and released when the view closes or the host goes offline.
 */
export function useOtherHosts(hosts: readonly HostInput[], selfId: string, enabled: boolean) {
  const [store] = useState(() => createHostDirectories({ client: hostClient, retain: api => retainDirectory(api as Paseo, false, false, "live") }));
  const remote = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const wanted = (enabled ? remoteHostIds(hosts, selfId) : []).join("\n");
  // A host whose API could not be borrowed, or whose reads fail (Paseo released that API when it switched the host's
  // connection), is synced again now and then: that borrows the current API, and is a no-op while it is still the same.
  const failing = [...remote].filter(([, entry]) => entry.failure || entry.read?.error).map(([serverId]) => serverId).join("\n");
  useEffect(() => {
    const ids = wanted ? wanted.split("\n") : [];
    store.sync(ids);
    if (!failing) return;
    const timer = setInterval(() => store.sync(ids), RETRY_MS);
    return () => clearInterval(timer);
  }, [store, wanted, failing]);
  useEffect(() => () => store.sync([]), [store]);
  return { remote, refresh: store.refresh };
}

export const stateLabels: Record<Exclude<HostPhase, "ready">, () => string> = {
  loading: () => t("coreAllHosts.loading"), failed: () => t("coreAllHosts.failed"), connecting: () => t("coreAllHosts.connecting"),
  offline: () => t("coreAllHosts.offline"), error: () => t("coreAllHosts.error"),
};
/** The host as the list names it: this one says so. */
export const hostName = (label: string, local: boolean) => local ? t("coreAllHosts.thisHost", { host: label }) : label;

/** A host: its own colour and name, then what needs you and what runs there, or why nothing is shown. A tap shows only its rows. */
function HostChip({ theme, host, selected, onPress }: { theme: PluginTheme; host: HostCard; selected: boolean; onPress: () => void }) {
  const { colors } = theme, name = hostName(host.label, host.local);
  const state = host.phase === "ready" ? null : stateLabels[host.phase]();
  const broken = host.phase === "failed" || host.phase === "error";
  const label = state ? t("coreAllHosts.hostState", { host: name, state: host.phase === "failed" && host.error ? t("coreAllHosts.failedDetail", { state, error: host.error }) : state })
    : t("coreAllHosts.hostCounts", { host: name, attention: host.attention, running: host.running });
  const mark = host.phase === "loading" || host.phase === "connecting" ? <Spinner size={11} color={hueColor(theme, "sky")} />
    : host.phase === "offline" ? <Icon name="WifiOff" size={12} color={colors.foregroundMuted} />
    : broken ? <Icon name="TriangleAlert" size={12} color={hueColor(theme, "red")} /> : <HueDot theme={theme} hue={hueFor(host.serverId)} size={8} />;
  const plus = host.truncated ? "+" : "";
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ selected }} {...aria({ pressed: selected })} onPress={onPress} hitSlop={{ top: 6, bottom: 6 }}
    style={press => ({ flexDirection: "row", alignItems: "center", gap: space.xs + 2, minHeight: control.sm, maxWidth: 280, paddingHorizontal: 10, borderRadius: radius.full, borderWidth: hairline,
      borderColor: selected ? colors.foregroundMuted : broken ? tint(hueColor(theme, "red"), 0.45) : colors.border,
      backgroundColor: selected ? colors.surface2 : (press as { hovered?: boolean }).hovered ? colors.surface1 : "transparent", opacity: press.pressed ? 0.8 : 1 })}>
    <View style={{ width: 12, height: 12, alignItems: "center", justifyContent: "center" }}>{mark}</View>
    <Text numberOfLines={1} style={{ flexShrink: 1, color: host.phase === "offline" ? colors.foregroundMuted : colors.foreground, fontSize: fontSize.small, fontWeight: selected ? "500" : "400" }}>{name}</Text>
    {state ? <Text numberOfLines={1} style={{ color: broken ? hueColor(theme, "red", "text") : colors.foregroundMuted, fontSize: fontSize.meta }}>{state}</Text> : <>
      {host.attention ? <Text style={{ color: hueColor(theme, "warn", "text"), fontSize: fontSize.meta, fontWeight: "700", fontVariant: ["tabular-nums"] }}>{host.attention}{plus}</Text> : null}
      {host.running ? <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
        <Spinner size={10} color={hueColor(theme, "run")} />
        <Text style={{ color: hueColor(theme, "run", "text"), fontSize: fontSize.meta, fontWeight: "600", fontVariant: ["tabular-nums"] }}>{host.running}{host.attention ? "" : plus}</Text>
      </View> : null}
      {!host.attention && !host.running ? <Icon name="Check" size={12} color={colors.foregroundMuted} /> : null}
    </>}
  </Pressable>;
}

/** The host a row lives on, in that host's colour. */
function HostTag({ theme, serverId, name }: { theme: PluginTheme; serverId: string; name: string }) {
  const color = hueColor(theme, hueFor(serverId));
  return <View style={{ flexDirection: "row", alignItems: "center", gap: 3, flexShrink: 1, minWidth: 0, maxWidth: 220, paddingHorizontal: 6, height: 18, borderRadius: radius.full, backgroundColor: tint(color, tintAlpha(theme)) }}>
    <Icon name="Server" size={10} color={color} />
    <Text numberOfLines={1} style={{ flexShrink: 1, color: hueColor(theme, hueFor(serverId), "text"), fontSize: 11, fontWeight: "700" }}>{name}</Text>
  </View>;
}

/**
 * One session on one host: its state, title and host, and the one-line reason from what Paseo reports (a pending request, an
 * error). Nothing of the board's own (recaps, rates, cache clocks, heartbeats) is drawn: those exist for this host only.
 */
const HostAgentRow = memo(function HostAgentRow({ theme, row, now, onOpen }: { theme: PluginTheme; row: HostRow; now: number; onOpen: (row: HostRow) => void }) {
  const { colors } = theme, agent = row.agent, phase = phaseOf(agent), look = phases[phase], color = hueColor(theme, look.hue);
  const name = hostName(row.hostLabel, row.local);
  const reason = activePhases.has(phase) && phase !== "running" && phase !== "starting" && (phase !== "unread" && phase !== "idle" || agent.note) ? reasonLine(agent, now) : null;
  const timer = phase === "running" && !!agent.activeTurnStartedAt;
  const trailing = timer ? <LiveTimer since={agent.activeTurnStartedAt!} color={hueColor(theme, "blue", "text")} />
    : <PhaseTag theme={theme} phase={phase} count={phase === "approval" ? agent.pendingPermissionCount : undefined} />;
  return <Pressable accessibilityRole="button" accessibilityLabel={t("coreAllHosts.row", { title: agent.title, state: look.label, host: name })} onPress={() => onOpen(row)}
    style={press => ({ flexDirection: "row", alignItems: "flex-start", gap: 10, paddingVertical: 10, paddingHorizontal: space.md, borderRadius: radius.md,
      backgroundColor: press.pressed || (press as { hovered?: boolean }).hovered ? colors.surface1 : loudPhases.has(phase) ? tint(color, tintAlpha(theme) * 0.45) : "transparent" })}>
    {look.hue !== "muted" ? <View style={{ position: "absolute", left: 0, top: 11, bottom: 11, width: 3, borderRadius: 2, backgroundColor: color }} /> : null}
    <View style={{ minHeight: 20, justifyContent: "center" }}><StatusGlyph theme={theme} phase={phase} /></View>
    <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm }}>
        <Text numberOfLines={2} style={{ flex: 1, color: colors.foreground, fontSize: fontSize.body, lineHeight: 20, fontWeight: "600" }}>{agent.title}</Text>
        <View style={{ minHeight: 20, justifyContent: "center", alignItems: "flex-end" }}>{trailing}</View>
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 6, rowGap: 3 }}>
        <HostTag theme={theme} serverId={row.hostId} name={row.hostLabel} />
        <View style={{ flex: 1, minWidth: 120 }}><MetaLine theme={theme} parts={[agent.projectName, timer ? null : agentTimeLabel(agent, now), providerLine(agent)]} /></View>
      </View>
      {reason ? <View style={{ flexDirection: "row", alignItems: "center", gap: 4, minWidth: 0 }}>
        <Icon name={reason.icon} size={12} color={hueColor(theme, reason.hue)} />
        <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: hueColor(theme, reason.hue, "text"), fontSize: fontSize.meta, lineHeight: 17, fontWeight: "600" }}>{reason.text}</Text>
      </View> : null}
    </View>
  </Pressable>;
});

type Item = { kind: "section"; key: string; group: DashboardGroup; count: number } | { kind: "row"; key: string; row: HostRow };

/**
 * 所有主机: one chip per host the app has added (this one first) and, below, what needs you and what runs on every connected
 * host. A row on this host opens its detail here (`onOpen`); a row on another host opens that session in Paseo on its own host.
 */
export function AllHostsView({ theme, view, now, onOpen }: { theme: PluginTheme; view: AllHosts; now: number; onOpen: (row: HostRow) => void }) {
  const { colors } = theme;
  const [only, setOnly] = useState<string | null>(null);
  // A host that left the list (removed, or the chip's host is gone) no longer narrows it.
  const shown = only && view.hosts.some(host => host.serverId === only) ? only : null;
  const items = useMemo(() => {
    const rows = shown ? view.rows.filter(row => row.hostId === shown) : view.rows, result: Item[] = [];
    (["attention", "running"] as const).forEach(group => {
      const members = rows.filter(row => row.group === group);
      if (!members.length) return;
      result.push({ kind: "section", key: `section:${group}`, group, count: members.length });
      members.forEach(row => result.push({ kind: "row", key: row.key, row }));
    });
    return result;
  }, [view.rows, shown]);
  const reading = view.hosts.some(host => host.phase === "loading" && (!shown || host.serverId === shown));
  // One host picked whose sessions cannot be shown: say why rather than that nothing needs you there.
  const picked = shown ? view.hosts.find(host => host.serverId === shown) : undefined;
  const unreachable = picked && picked.phase !== "ready" && picked.phase !== "loading" ? picked : null;
  const empty = reading ? <Skeleton theme={theme} rows={4} />
    : unreachable ? <EmptyState theme={theme} icon={unreachable.phase === "offline" ? "WifiOff" : unreachable.phase === "connecting" ? "Network" : "TriangleAlert"} tone={unreachable.phase === "connecting" ? "info" : unreachable.phase === "offline" ? "neutral" : "danger"}
      title={t("coreAllHosts.hostState", { host: hostName(unreachable.label, unreachable.local), state: stateLabels[unreachable.phase as Exclude<HostPhase, "ready">]() })} message={unreachable.phase === "failed" ? unreachable.error ?? undefined : undefined} />
    : <EmptyState theme={theme} icon="Network" title={t("coreAllHosts.emptyTitle")} message={t("coreAllHosts.emptyMessage")} />;
  return <View style={{ flex: 1, minHeight: 0 }}>
    <ChipBar>{view.hosts.map(host => <HostChip key={host.serverId} theme={theme} host={host} selected={shown === host.serverId} onPress={() => setOnly(shown === host.serverId ? null : host.serverId)} />)}</ChipBar>
    <FlatList data={items} keyExtractor={item => item.key} style={{ flex: 1, minHeight: 0 }} contentContainerStyle={{ paddingHorizontal: space.xs, paddingBottom: space.xl }}
      initialNumToRender={18} maxToRenderPerBatch={20} windowSize={7} extraData={now}
      ListEmptyComponent={empty}
      ListFooterComponent={<Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17, paddingHorizontal: space.md, paddingTop: space.md }}>{t("coreAllHosts.note")}</Text>}
      renderItem={({ item }) => item.kind === "section" ? <GroupHeader theme={theme} group={item.group} title={groupTitles[item.group]} count={item.count} />
        : <HostAgentRow theme={theme} row={item.row} now={now} onOpen={onOpen} />} />
  </View>;
}
