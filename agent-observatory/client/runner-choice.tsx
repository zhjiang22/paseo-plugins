import { t } from "../shared/text";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { GROK_DEFAULT_EFFORT, GROK_DEFAULT_MODEL, GROK_EFFORTS, grokModelSchema, type GrokEffort, type InsightRunner, type InsightRunnerOption } from "../shared/insights";
import { isLoopbackHost, type OpenAiRecapRunner, type RecapKeyState, type RecapRunner } from "../shared/recap";
import { Badge, Banner, Button, Chip, Skeleton, TextField, fontSize, hue, isDarkTheme, radius, space, withAlpha, type Hue } from "./kit";
import { useInsightModels } from "./use-insight-overview";

/** Who writes reports and suggestions (分析设置) and 每轮小结 (recap-settings.tsx): the runner choices both offer. */
export const sameRunner = (a: unknown, b: unknown) => !!a && !!b && JSON.stringify(a) === JSON.stringify(b);
const accessLooks: Record<InsightRunnerOption["access"], { label: string; hue: Hue; icon: string; hint: string }> = {
  none: { get label() { return t("coreInsightSettings.noTools"); }, hue: "green", icon: "ShieldCheck", get hint() { return t("coreInsightSettings.noToolsAreProvidedAndAllCalls"); } },
  read: { get label() { return t("coreInsightSettings.readOnly"); }, hue: "teal", icon: "Eye", get hint() { return t("coreInsightSettings.runsInReadOnlyModeCanView"); } },
  ask: { get label() { return t("coreInsightSettings.rejectApprovalRequests"); }, hue: "amber", icon: "ShieldAlert", get hint() { return t("coreInsightSettings.noReadOnlyModeToolRequestsNeeding"); } },
};

function AccessBadge({ theme, access }: { theme: PluginTheme; access: InsightRunnerOption["access"] }) {
  const look = accessLooks[access];
  return <Badge theme={theme} label={look.label} tone={look.hue} icon={look.icon} />;
}

/** What a radio card draws; an InsightRunnerOption fits it, and so does the recap-only direct endpoint. */
export interface RunnerChoiceOption {
  label: string; available: boolean; access: InsightRunnerOption["access"];
  detail?: string | null; providerLabel?: string | null; modelLabel?: string | null; thinkingLabel?: string | null; reason?: string | null;
}

/** A runner as a radio card: the chosen one gets a coloured edge and tint. Also 每轮小结's runner choice (recap-settings.tsx). */
export function Choice({ theme, option, selected, badge, onPress }: { theme: PluginTheme; option: RunnerChoiceOption; selected: boolean; badge?: string; onPress: () => void }) {
  const { colors } = theme, dark = isDarkTheme(theme), main = hue(theme, "teal");
  const parts = [option.providerLabel, option.modelLabel, option.thinkingLabel].filter(Boolean);
  return <Pressable accessibilityRole="radio" accessibilityLabel={t("coreInsightSettings.runnerAvailability", { label: option.label, availability: option.available ? "" : t("coreInsightSettings.unavailable") })} accessibilityState={{ checked: selected, disabled: !option.available }} aria-checked={selected}
    disabled={!option.available} onPress={onPress}
    style={state => [{ flexDirection: "row", alignItems: "flex-start", gap: space.md, padding: space.md, borderRadius: radius.lg, borderWidth: selected ? 1.5 : 1,
      borderColor: selected ? main : colors.border, backgroundColor: selected ? withAlpha(main, dark ? 0.14 : 0.08) : "transparent", opacity: option.available ? state.pressed ? 0.8 : 1 : 0.5 }]}>
    <View style={{ width: 18, height: 18, marginTop: 2, borderRadius: 9, borderWidth: 2, borderColor: selected ? main : colors.foregroundMuted, alignItems: "center", justifyContent: "center" }}>
      {selected ? <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: main }} /> : null}
    </View>
    <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
        <Text style={{ color: colors.foreground, fontSize: fontSize.body, fontWeight: "700" }}>{option.label}</Text>
        {badge ? <Badge theme={theme} label={badge} tone="violet" solid /> : null}
        <AccessBadge theme={theme} access={option.access} />
      </View>
      {parts.length ? <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{parts.join(" · ")}</Text> : null}
      {option.detail ? <Text numberOfLines={2} style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{option.detail}</Text> : null}
      {option.reason ? <Text style={{ color: hue(theme, option.available ? "amber" : "red", "text"), fontSize: fontSize.meta }}>{option.reason}</Text> : null}
    </View>
  </Pressable>;
}

type GrokRunner = Extract<InsightRunner, { kind: "grok" }>;
/**
 * The built-in Grok CLI's model and reasoning effort; unset values are the defaults, so an untouched choice stays `{ kind: "grok" }`.
 * `defaultEffort`: what an unset effort means (xhigh for analyses, low for 每轮小结).
 */
export function GrokOptions({ theme, runner, busy, onSave, defaultEffort = GROK_DEFAULT_EFFORT }: { theme: PluginTheme; runner: GrokRunner; busy: boolean; onSave: (runner: GrokRunner) => void; defaultEffort?: GrokEffort }) {
  const { colors } = theme;
  const [model, setModel] = useState(runner.model ?? "");
  const [effort, setEffort] = useState<GrokEffort>(runner.effort ?? defaultEffort);
  useEffect(() => { setModel(runner.model ?? ""); setEffort(runner.effort ?? defaultEffort); }, [runner.model, runner.effort, defaultEffort]);
  const id = model.trim(), valid = !id || grokModelSchema.safeParse(id).success;
  const next: GrokRunner = { kind: "grok", ...(id && id !== GROK_DEFAULT_MODEL ? { model: id } : {}), ...(effort !== defaultEffort ? { effort } : {}) };
  const changed = next.model !== runner.model || next.effort !== runner.effort;
  return <View style={{ gap: space.md, marginLeft: space.md, padding: space.md, borderRadius: radius.lg, borderWidth: 1, borderColor: withAlpha(hue(theme, "teal"), 0.35) }}>
    <TextField theme={theme} label={t("coreInsightSettings.grokModel")} value={model} onChangeText={setModel} placeholder={t("coreInsightSettings.default", { value1: GROK_DEFAULT_MODEL })}
      hint={valid ? t("coreInsightSettings.leaveBlankForTheDefaultModelOther") : t("coreInsightSettings.modelIdsMayContainOnlyLettersNumbers")} />
    <View style={{ gap: space.xs }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "500" }}>{t("coreInsightSettings.reasoningLevel")}</Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        {GROK_EFFORTS.map(option => <Chip key={option} theme={theme} label={option === defaultEffort ? t("coreInsightSettings.default", { value1: option }) : option} tone="violet" selected={effort === option} onPress={() => setEffort(option)} />)}
      </View>
    </View>
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
      <Button theme={theme} variant="primary" icon="Check" label={t("coreInsightSettings.saveGrokSettings")} busy={busy} disabled={busy || !valid || !changed} onPress={() => onSave(next)} />
      {runner.model || runner.effort ? <Button theme={theme} variant="ghost" icon="RotateCcw" label={t("coreInsightSettings.restoreDefaults")} disabled={busy} onPress={() => onSave({ kind: "grok" })} /> : null}
    </View>
  </View>;
}

/** Provider → model → thinking, for models no profile covers. */
export function OtherModel({ theme, providers, current, busy, onUse }: { theme: PluginTheme; providers: readonly { provider: string; label: string; available: boolean; reason: string | null; access: InsightRunnerOption["access"] }[];
  current?: Extract<InsightRunner, { kind: "provider" }>; busy: boolean; onUse: (runner: Extract<InsightRunner, { kind: "provider" }>) => void }) {
  const { colors } = theme;
  const [provider, setProvider] = useState<string | null>(current?.provider ?? null);
  const [model, setModel] = useState<string | null>(current?.model ?? null);
  const [thinking, setThinking] = useState<string | null>(current?.thinkingOptionId ?? null);
  const [all, setAll] = useState(false);
  const models = useInsightModels(provider);
  const list = models.data?.models ?? [];
  const chosen = list.find(item => item.id === model) ?? list.find(item => item.isDefault) ?? list[0];
  useEffect(() => { if (chosen && !list.some(item => item.id === model)) { setModel(chosen.id); setThinking(chosen.defaultThinkingOptionId); } }, [chosen?.id, provider]);
  const entry = providers.find(item => item.provider === provider);
  const shown = all ? list : list.slice(0, 8);
  return <View style={{ gap: space.md }}>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
      {providers.map(item => <Chip key={item.provider} theme={theme} label={item.label} tone={item.available ? "teal" : undefined} selected={provider === item.provider}
        onPress={item.available ? () => { setProvider(item.provider); setModel(null); setThinking(null); setAll(false); } : undefined} />)}
    </View>
    {entry ? <View style={{ gap: space.sm }}>
      <AccessBadge theme={theme} access={entry.access} />
      {models.isPending ? <Skeleton theme={theme} rows={2} /> : null}
      {models.error ? <Banner theme={theme} tone="danger" message={t("coreInsightSettings.couldNotLoadModelList", { value1: models.error.message })} /> : null}
      {shown.map(item => <Pressable key={item.id} accessibilityRole="radio" accessibilityLabel={item.label} accessibilityState={{ checked: chosen?.id === item.id }} aria-checked={chosen?.id === item.id}
        onPress={() => { setModel(item.id); setThinking(item.defaultThinkingOptionId); }}
        style={state => ({ flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 34, paddingHorizontal: space.sm, borderRadius: radius.md, opacity: state.pressed ? 0.75 : 1,
          backgroundColor: chosen?.id === item.id ? withAlpha(hue(theme, "teal"), 0.12) : "transparent" })}>
        <Icon name={chosen?.id === item.id ? "CircleDot" : "Circle"} size={14} color={chosen?.id === item.id ? hue(theme, "teal") : colors.foregroundMuted} />
        <Text numberOfLines={1} style={{ flex: 1, color: colors.foreground, fontSize: fontSize.small, fontWeight: chosen?.id === item.id ? "700" : "500" }}>{item.label}</Text>
        {item.isDefault ? <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{t("coreInsightSettings.default2")}</Text> : null}
      </Pressable>)}
      {list.length > 8 ? <Pressable accessibilityRole="button" onPress={() => setAll(!all)} style={{ alignSelf: "flex-start", paddingVertical: 4, paddingHorizontal: space.sm }}>
        <Text style={{ color: hue(theme, "teal", "text"), fontSize: fontSize.small, fontWeight: "700" }}>{all ? t("coreInsightSettings.collapse") : t("coreInsightSettings.showAllModels", { value1: list.length })}</Text>
      </Pressable> : null}
      {chosen?.thinking.length ? <View style={{ gap: space.xs }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontWeight: "600" }}>{t("coreInsightSettings.reasoningEffort")}</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
          {chosen.thinking.map(option => <Chip key={option.id} theme={theme} label={option.label} tone="violet" selected={(thinking ?? chosen.defaultThinkingOptionId) === option.id} onPress={() => setThinking(option.id)} />)}
        </View>
      </View> : null}
      {chosen ? <View style={{ alignItems: "flex-start" }}><Button theme={theme} variant="primary" icon="Check" busy={busy} disabled={busy} label={t("coreInsightSettings.use", { value1: chosen.label })}
        onPress={() => onUse({ kind: "provider", provider: entry.provider, model: chosen.id, thinkingOptionId: thinking ?? chosen.defaultThinkingOptionId })} /></View> : null}
    </View> : <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{t("coreInsightSettings.selectAProviderThenChooseAModel")}</Text>}
  </View>;
}

const openAiInitial = (runner: Extract<RecapRunner, { kind: "openai" }> | null) => ({
  baseUrl: runner?.baseUrl ?? "", model: runner?.model ?? "", reasoning: runner?.reasoningEffort ?? "",
  maxTokens: runner?.maxTokens === undefined ? "" : String(runner.maxTokens),
  timeout: runner?.timeoutSeconds === undefined ? "" : String(runner.timeoutSeconds),
});

/**
 * The direct OpenAI-compatible endpoint's form (每轮小结 only): base URL, model, optional effort/limits and a write-only
 * API key. A key is saved through its own RPC into the host sidecar; the settings themselves never carry it.
 */
export function OpenAiRunnerForm({ theme, runner, busy, keyState, keyBusy = false, onSave, onClearKey }: {
  theme: PluginTheme; runner: Extract<RecapRunner, { kind: "openai" }> | null; busy: boolean; keyState?: RecapKeyState; keyBusy?: boolean;
  /** Resolves true once saved: the key field then empties (the host keeps the key, and shows only its masked preview). */
  onSave: (runner: OpenAiRecapRunner, apiKey: string) => Promise<boolean>; onClearKey: () => void;
}) {
  const { colors } = theme, initial = openAiInitial(runner);
  const [baseUrl, setBaseUrl] = useState(initial.baseUrl), [model, setModel] = useState(initial.model);
  const [reasoning, setReasoning] = useState(initial.reasoning), [maxTokens, setMaxTokens] = useState(initial.maxTokens), [timeout, setTimeoutValue] = useState(initial.timeout);
  const [apiKey, setApiKey] = useState("");
  useEffect(() => {
    const next = openAiInitial(runner);
    setBaseUrl(next.baseUrl); setModel(next.model); setReasoning(next.reasoning); setMaxTokens(next.maxTokens); setTimeoutValue(next.timeout);
  }, [runner?.baseUrl, runner?.model, runner?.reasoningEffort, runner?.maxTokens, runner?.timeoutSeconds]);

  const base = baseUrl.trim(), id = model.trim();
  let urlValid = false, urlProblem: string | null = null;
  try {
    const url = new URL(base);
    if (url.protocol !== "http:" && url.protocol !== "https:") urlProblem = t("recap.openaiInvalidUrl");
    else if (url.username || url.password || url.search || url.hash) urlProblem = t("recap.openaiInvalidUrl");
    else if (url.protocol === "http:" && !isLoopbackHost(url.hostname)) urlProblem = t("recap.openaiInvalidUrl");
    else urlValid = true;
  } catch { if (base) urlProblem = t("recap.openaiInvalidUrl"); }
  const maxNumber = maxTokens.trim() ? Number(maxTokens) : undefined;
  const timeoutNumber = timeout.trim() ? Number(timeout) : undefined;
  const maxValid = maxNumber === undefined || (Number.isInteger(maxNumber) && maxNumber >= 64 && maxNumber <= 8192);
  const timeoutValid = timeoutNumber === undefined || (Number.isInteger(timeoutNumber) && timeoutNumber >= 5 && timeoutNumber <= 120);
  const valid = urlValid && !!id && maxValid && timeoutValid;
  const keyHint = keyState?.hasKey
    ? keyState.matchesBaseUrl ? t("recap.openaiKeySaved", { preview: keyState.preview }) : t("recap.openaiKeyOther")
    : t("recap.openaiKeyMissing");
  const next: OpenAiRecapRunner | null = valid ? { kind: "openai", baseUrl: base, model: id,
    ...(reasoning.trim() ? { reasoningEffort: reasoning.trim() } : {}),
    ...(maxNumber !== undefined ? { maxTokens: maxNumber } : {}),
    ...(timeoutNumber !== undefined ? { timeoutSeconds: timeoutNumber } : {}) } : null;

  return <View style={{ gap: space.md, marginLeft: space.md, padding: space.md, borderRadius: radius.lg, borderWidth: 1, borderColor: withAlpha(hue(theme, "teal"), 0.35) }}>
    <TextField theme={theme} label={t("recap.openaiBaseUrl")} value={baseUrl} onChangeText={setBaseUrl} placeholder="http://127.0.0.1:3425/v1"
      hint={urlProblem ?? t("recap.openaiBaseUrlHint")} />
    <TextField theme={theme} label={t("recap.openaiModel")} value={model} onChangeText={setModel} placeholder="opencode-go/deepseek-v4.1-flash" />
    <TextField theme={theme} label={t("recap.openaiReasoning")} value={reasoning} onChangeText={setReasoning} placeholder="high" />
    <View style={{ flexDirection: "row", gap: space.md }}>
      <View style={{ flex: 1 }}><TextField theme={theme} label={t("recap.openaiMaxTokens")} value={maxTokens} onChangeText={setMaxTokens} placeholder="2000" /></View>
      <View style={{ flex: 1 }}><TextField theme={theme} label={t("recap.openaiTimeout")} value={timeout} onChangeText={setTimeoutValue} placeholder="30" /></View>
    </View>
    <TextField theme={theme} label={t("recap.openaiKey")} value={apiKey} onChangeText={setApiKey} secure placeholder={keyState?.hasKey ? "••••" : ""} hint={keyHint} />
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm }}>
      <Button theme={theme} variant="primary" icon="Check" label={t("recap.openaiSave")} busy={busy} disabled={busy || !next} onPress={() => { if (next) void onSave(next, apiKey.trim()).then(saved => { if (saved) setApiKey(""); }); }} />
      {keyState?.hasKey ? <Button theme={theme} variant="ghost" icon="Trash2" label={t("recap.openaiClearKey")} busy={keyBusy} disabled={keyBusy || busy} onPress={onClearKey} /> : null}
    </View>
    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 17 }}>{t("recap.openaiNote")}</Text>
  </View>;
}
