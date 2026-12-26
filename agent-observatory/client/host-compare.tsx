import { t, type MessageId } from "../shared/text";
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { ScrollView, Text, View, type LayoutChangeEvent } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { usePaseo } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { remoteHostIds, type AllHosts, type HostCard, type HostInput, type HostPhase, type HostRow } from "../shared/all-hosts";
import { compareHosts, groupCells, type CompareRow, type CompareSection, type HostInventory, type HostProvider, type Part, type PluginCell, type ProviderCell, type ProviderState } from "../shared/host-compare";
import { quotaPercent, quotaTone, quotaWindowLabel } from "../shared/quota";
import { AllHostsView, hostName, stateLabels } from "./all-hosts";
import { useQuotaPercent } from "./display-settings";
import { createHostInventories, type InventoryApi } from "./host-inventories";
import { hostClient } from "./hosts";
import { HueDot, Segmented, fontSize, hairline, hue, hueFor, radius, space, toneColor, toneHues, type Tone } from "./kit";
import { Spinner } from "./status";
import { Switch } from "./ui";

export type HostsMode = "sessions" | "compare";
const RETRY_MS = 10_000;

/** What 对比 reads from every connected host, this one included, only while it is shown; forgotten when it closes. */
export function useHostInventories(hosts: readonly HostInput[], selfId: string, enabled: boolean) {
  const paseo = usePaseo();
  const [store] = useState(() => createHostInventories({ client: serverId => (serverId === selfId ? paseo : hostClient(serverId)) as unknown as InventoryApi }));
  const inventories = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const wanted = (enabled ? [selfId, ...remoteHostIds(hosts, selfId)] : []).join("\n");
  // A host whose API could not be borrowed is asked for again now and then, as 所有主机 does.
  const failing = [...inventories].filter(([, value]) => value.plugins.state === "failed" && value.providers.state === "failed").map(([serverId]) => serverId).join("\n");
  useEffect(() => {
    const ids = wanted ? wanted.split("\n") : [];
    store.sync(ids);
    if (!failing) return;
    const timer = setInterval(() => store.sync(ids), RETRY_MS);
    return () => clearInterval(timer);
  }, [store, wanted, failing]);
  useEffect(() => () => store.sync([]), [store]);
  return { inventories, refresh: store.refresh };
}

type AnyCell = ProviderCell | PluginCell;
const cellLabels: Record<AnyCell, MessageId> = {
  ready: "coreHostCompare.ready", error: "coreHostCompare.error", unavailable: "coreHostCompare.unavailable", disabled: "coreHostCompare.disabled",
  on: "coreHostCompare.on", off: "coreHostCompare.off", missing: "coreHostCompare.missing", unknown: "coreHostCompare.unknown",
};
const cellLooks: Record<AnyCell, { icon: string; tone: Tone }> = {
  ready: { icon: "Check", tone: "success" }, on: { icon: "Check", tone: "success" }, error: { icon: "TriangleAlert", tone: "danger" },
  missing: { icon: "Minus", tone: "warning" }, unavailable: { icon: "Ban", tone: "neutral" }, disabled: { icon: "CircleOff", tone: "neutral" },
  off: { icon: "CircleOff", tone: "neutral" }, unknown: { icon: "CircleHelp", tone: "neutral" },
};
const providerOrder: readonly ProviderCell[] = ["missing", "error", "unavailable", "disabled", "ready", "unknown"];
const pluginOrder: readonly PluginCell[] = ["missing", "off", "on", "unknown"];
const ink = (theme: PluginTheme, tone: Tone) => tone === "neutral" ? theme.colors.foregroundMuted : toneColor(theme, tone);

const Muted = ({ theme, children, lines }: { theme: PluginTheme; children: string; lines?: number }) =>
  <Text numberOfLines={lines} style={{ color: theme.colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{children}</Text>;

/** A block of a card: what it is, then its content, or that it is being read or could not be. */
function Block<Value>({ theme, title, part, children }: { theme: PluginTheme; title: string; part: Part<Value> | undefined; children: (value: Value) => ReactNode }) {
  return <View style={{ gap: space.xs + 2 }}>
    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontWeight: "700", letterSpacing: 0.4, textTransform: "uppercase" }}>{title}</Text>
    {part?.state === "ready" ? children(part.value) : <Muted theme={theme} lines={2}>{part?.state === "failed" ? t("coreHostCompare.readFailed") : t("coreHostCompare.reading")}</Muted>}
  </View>;
}

function ProviderChips({ theme, providers }: { theme: PluginTheme; providers: HostProvider[] }) {
  const { colors } = theme;
  // Providers that are set up there are chips; the ones switched off or not installed share one quiet line.
  const shown = providers.filter(item => item.state === "ready" || item.state === "loading" || item.state === "error");
  const rest = providers.filter(item => !shown.includes(item));
  const chip = (state: ProviderState) => state === "loading" ? null : cellLooks[state];
  return <View style={{ gap: space.xs + 2 }}>
    {shown.length ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs + 2 }}>{shown.map(item => {
      const look = chip(item.state);
      return <View key={item.id} accessible accessibilityLabel={`${item.label}: ${item.state === "loading" ? t("coreHostCompare.reading") : t(cellLabels[item.state])}`}
        style={{ flexDirection: "row", alignItems: "center", gap: space.xs, minHeight: 24, maxWidth: "100%", paddingHorizontal: space.sm, borderRadius: radius.full, borderWidth: hairline, borderColor: item.state === "error" ? toneColor(theme, "danger", "line") : colors.border }}>
        {look ? <Icon name={look.icon} size={12} color={ink(theme, look.tone)} /> : <Spinner size={10} color={colors.foregroundMuted} />}
        <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foreground, fontSize: fontSize.meta }}>{item.label}</Text>
        {item.state === "error" ? <Text style={{ color: toneColor(theme, "danger"), fontSize: fontSize.meta, fontWeight: "600" }}>{t("coreHostCompare.error")}</Text> : null}
      </View>;
    })}</View> : <Muted theme={theme}>{t("coreHostCompare.none")}</Muted>}
    {rest.length ? <Muted theme={theme}>{t("coreHostCompare.notSetUp", { names: rest.map(item => item.label).join(", ") })}</Muted> : null}
  </View>;
}

function Card({ theme, host, inventory, width }: { theme: PluginTheme; host: HostCard; inventory: HostInventory | undefined; width: number | "100%" }) {
  const { colors } = theme, online = host.status === "online", percent = useQuotaPercent();
  const state = online ? t("coreHostCompare.online") : stateLabels[host.phase as Exclude<HostPhase, "ready">]();
  const count = (id: MessageId, value: number, tone: Tone) => <Text style={{ color: value ? ink(theme, tone) : colors.foregroundMuted, fontSize: fontSize.small, fontWeight: value ? "600" : "400", fontVariant: ["tabular-nums"] }}>
    {t(id, { count: `${value}${host.truncated ? "+" : ""}` })}</Text>;
  return <View accessibilityLabel={t("coreAllHosts.hostState", { host: hostName(host.label, host.local), state })}
    style={{ width, gap: space.md, padding: space.md, borderRadius: radius.lg, borderWidth: hairline, borderColor: colors.border, backgroundColor: online ? colors.surface1 : "transparent", borderStyle: online ? "solid" : "dashed" }}>
    <View style={{ gap: space.xs }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <HueDot theme={theme} hue={hueFor(host.serverId)} size={10} />
        <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: online ? colors.foreground : colors.foregroundMuted, fontSize: fontSize.title, fontWeight: "600" }}>{hostName(host.label, host.local)}</Text>
        <Icon name={online ? "Wifi" : "WifiOff"} size={12} color={online ? toneColor(theme, "success", "mark") : colors.foregroundMuted} />
        <Text style={{ color: online ? toneColor(theme, "success") : colors.foregroundMuted, fontSize: fontSize.meta }}>{state}</Text>
      </View>
      {!online ? <Muted theme={theme}>{t("coreHostCompare.nothingKnown")}</Muted>
        : host.phase === "ready" ? <View style={{ flexDirection: "row", flexWrap: "wrap", columnGap: space.md }}>{count("coreHostCompare.needYou", host.attention, "warning")}{count("coreHostCompare.running", host.running, "info")}</View>
        : <Muted theme={theme}>{host.phase === "loading" ? t("coreHostCompare.reading") : t("coreAllHosts.failed")}</Muted>}
    </View>
    {online ? <>
      <Block theme={theme} title={t("coreHostCompare.providers")} part={inventory?.providers}>{providers => <ProviderChips theme={theme} providers={providers} />}</Block>
      <Block theme={theme} title={t("coreHostCompare.plugins")} part={inventory?.plugins}>{plugins =>
        <Text style={{ color: colors.foreground, fontSize: fontSize.small }}>{t("coreHostCompare.pluginCount", { count: plugins.length, on: plugins.filter(item => item.on).length })}</Text>}</Block>
      <Block theme={theme} title={t("coreHostCompare.usage")} part={inventory?.usage}>{lines => lines.length ? <View style={{ gap: space.xs }}>{lines.slice(0, 3).map(line => {
        const tone = quotaTone(line.usedPct);
        return <View key={line.id} style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: fontSize.small }}>{t("coreHostCompare.usageLine", { provider: line.provider, window: quotaWindowLabel(line.window, line.label) })}</Text>
          <Text style={{ color: tone === "neutral" || tone === "ok" ? colors.foreground : hue(theme, toneHues[tone], "text"), fontSize: fontSize.small, fontWeight: "600", fontVariant: ["tabular-nums"] }}>{quotaPercent(line.usedPct, percent)?.text}</Text>
        </View>;
      })}</View> : <Muted theme={theme}>{t("coreHostCompare.none")}</Muted>}</Block>
    </> : null}
  </View>;
}

interface Named { name: string }

/** One row where there is no room for a column per host: each value with the hosts that have it. */
function ListRow<Cell extends AnyCell>({ theme, row, hosts, order }: { theme: PluginTheme; row: CompareRow<Cell>; hosts: readonly Named[]; order: readonly Cell[] }) {
  return <View style={{ gap: space.xs, paddingVertical: space.sm + 2, borderBottomWidth: hairline, borderBottomColor: theme.colors.border }}>
    <Text numberOfLines={2} style={{ color: theme.colors.foreground, fontSize: fontSize.body, fontWeight: "600" }}>{row.label}</Text>
    {groupCells(row.cells, order).map(group => {
      const look = cellLooks[group.cell];
      return <View key={group.cell} style={{ flexDirection: "row", alignItems: "flex-start", gap: space.xs + 2 }}>
        <View style={{ height: 18, justifyContent: "center" }}><Icon name={look.icon} size={13} color={ink(theme, look.tone)} /></View>
        <Text style={{ flex: 1, minWidth: 0, color: theme.colors.foregroundMuted, fontSize: fontSize.small, lineHeight: 18 }}>
          <Text style={{ color: ink(theme, look.tone), fontWeight: "600" }}>{t(cellLabels[group.cell])}: </Text>{group.hosts.map(index => hosts[index]!.name).join(", ")}
        </Text>
      </View>;
    })}
  </View>;
}

const NAME_WIDTH = 220, COLUMN_WIDTH = 120;

function Matrix<Cell extends AnyCell>({ theme, title, section, rows, hosts, order, wide }: { theme: PluginTheme; title: string; section: CompareSection<Cell>; rows: CompareRow<Cell>[]; hosts: readonly Named[]; order: readonly Cell[]; wide: boolean }) {
  const { colors } = theme;
  const column = { flex: 1, minWidth: 0, paddingHorizontal: space.xs } as const;
  return <View>
    <View style={{ flexDirection: "row", alignItems: "flex-end", paddingVertical: space.xs + 2, borderBottomWidth: hairline, borderBottomColor: colors.border }}>
      <Text accessibilityRole="header" style={{ ...(wide ? { width: NAME_WIDTH } : { flex: 1 }), color: colors.foreground, fontSize: fontSize.small, fontWeight: "700" }}>{title}</Text>
      {wide && rows.length ? hosts.map((host, index) => <Text key={index} numberOfLines={2} style={{ ...column, color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{host.name}</Text>) : null}
    </View>
    {!rows.length ? <View style={{ paddingVertical: space.sm + 2 }}><Muted theme={theme}>{section.known < 2 ? t("coreHostCompare.notComparable") : t("coreHostCompare.same")}</Muted></View>
      : !wide ? rows.map(row => <ListRow key={row.id} theme={theme} row={row} hosts={hosts} order={order} />)
      : rows.map(row => <View key={row.id} style={{ flexDirection: "row", alignItems: "center", minHeight: 36, paddingVertical: space.xs, borderBottomWidth: hairline, borderBottomColor: colors.border }}>
        <Text numberOfLines={2} style={{ width: NAME_WIDTH, paddingRight: space.sm, color: colors.foreground, fontSize: fontSize.small, fontWeight: "500" }}>{row.label}</Text>
        {row.cells.map((cell, index) => {
          const look = cellLooks[cell];
          return <View key={index} accessible accessibilityLabel={t("coreHostCompare.inCell", { name: row.label, host: hosts[index]!.name, state: t(cellLabels[cell]) })} style={{ ...column, flexDirection: "row", alignItems: "center", gap: space.xs }}>
            <Icon name={look.icon} size={13} color={ink(theme, look.tone)} />
            <Text numberOfLines={1} style={{ flexShrink: 1, color: ink(theme, look.tone), fontSize: fontSize.meta, fontWeight: cell === "missing" || cell === "error" ? "700" : "400" }}>{t(cellLabels[cell])}</Text>
          </View>;
        })}
      </View>)}
  </View>;
}

/** 对比: a card per host, then the providers and plugins the hosts do not agree on. */
export function HostCompareView({ theme, view, inventories }: { theme: PluginTheme; view: AllHosts; inventories: ReadonlyMap<string, HostInventory> }) {
  const { colors } = theme;
  const [onlyDifferences, setOnlyDifferences] = useState(true);
  const [width, setWidth] = useState(0);
  const hosts = view.hosts.map(host => ({ name: host.label }));
  // A host the app is not connected to is unknown, whatever an earlier read said.
  const readable = new Map(view.hosts.flatMap(host => { const value = host.status === "online" ? inventories.get(host.serverId) : undefined; return value ? [[host.serverId, value] as const] : []; }));
  const compared = compareHosts(view.hosts.map(host => host.serverId), readable);
  const inner = Math.max(0, width - 2 * space.md);
  const columns = Math.max(1, Math.min(view.hosts.length, Math.floor((inner + space.md) / (300 + space.md))));
  const cardWidth = columns > 1 ? Math.floor((inner - (columns - 1) * space.md) / columns) : "100%" as const;
  const wide = inner >= NAME_WIDTH + hosts.length * COLUMN_WIDTH;
  const pick = <Cell extends string>(section: CompareSection<Cell>) => onlyDifferences ? section.rows.filter(row => row.differs) : section.rows;
  const reading = view.hosts.some(host => host.status === "online" && [readable.get(host.serverId)?.providers, readable.get(host.serverId)?.plugins].some(part => !part || part.state === "loading"));
  return <ScrollView style={{ flex: 1, minHeight: 0 }} contentContainerStyle={{ paddingHorizontal: space.md, paddingBottom: space.xl, gap: space.lg }} onLayout={(event: LayoutChangeEvent) => setWidth(event.nativeEvent.layout.width)}>
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "flex-start", gap: space.md }}>
      {view.hosts.map(host => <Card key={host.serverId} theme={theme} host={host} inventory={readable.get(host.serverId)} width={cardWidth} />)}
    </View>
    <View style={{ gap: space.sm }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Text accessibilityRole="header" style={{ flex: 1, color: colors.foreground, fontSize: fontSize.title, fontWeight: "600" }}>{t("coreHostCompare.differences")}</Text>
        {reading ? <Spinner size={12} color={colors.foregroundMuted} /> : null}
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.small }}>{t("coreHostCompare.onlyDifferences")}</Text>
        <Switch theme={theme} label={t("coreHostCompare.onlyDifferences")} value={onlyDifferences} onChange={setOnlyDifferences} />
      </View>
      <View style={{ gap: space.lg }}>
        <Matrix theme={theme} title={t("coreHostCompare.providers")} section={compared.providers} rows={pick(compared.providers)} hosts={hosts} order={providerOrder} wide={wide} />
        <Matrix theme={theme} title={t("coreHostCompare.plugins")} section={compared.plugins} rows={pick(compared.plugins)} hosts={hosts} order={pluginOrder} wide={wide} />
      </View>
    </View>
    <Muted theme={theme}>{t("coreHostCompare.note")}</Muted>
  </ScrollView>;
}

/** 所有主机: its sessions, or the hosts side by side. */
export function HostsScreen({ theme, view, mode, onMode, inventories, now, onOpen }: {
  theme: PluginTheme; view: AllHosts; mode: HostsMode; onMode: (mode: HostsMode) => void; inventories: ReadonlyMap<string, HostInventory>; now: number; onOpen: (row: HostRow) => void;
}) {
  return <View style={{ flex: 1, minHeight: 0 }}>
    <View style={{ paddingHorizontal: space.md, paddingTop: space.sm, paddingBottom: mode === "compare" ? space.md : 0 }}>
      <Segmented theme={theme} value={mode} onChange={onMode} accessibilityLabel={t("coreHostCompare.views")}
        options={[{ value: "sessions", label: t("coreHostCompare.sessions"), icon: "MessagesSquare" }, { value: "compare", label: t("coreHostCompare.compare"), icon: "Columns3" }]} />
    </View>
    {mode === "compare" ? <HostCompareView theme={theme} view={view} inventories={inventories} /> : <AllHostsView theme={theme} view={view} now={now} onOpen={onOpen} />}
  </View>;
}
