import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import type { Target, Policy } from "../shared/config.ts";
import type { Choices } from "../shared/contracts.ts";
import { SettingsCard, SettingsRow, SettingsSelect, SettingsSwitch, SettingsInput } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { useImI18n } from "./i18n.ts";

interface RouteEditorProps {
  theme: PluginSurfaceProps["theme"];
  choices: Choices | null;
  target: Target | null;
  disabled?: boolean;
  onChange: (target: Target | null) => void;
}

function AgentTargetEditor({
  theme,
  choices,
  target,
  disabled,
  onChange,
}: { target: Extract<Target, { kind: "agent" }> } & Omit<RouteEditorProps, "target"> & { target: Target }) {
  const { t } = useImI18n();
  const agentTarget = target.kind === "agent" ? target : null;
  return (
    <View style={{ gap: 8 }}>
      <SettingsSelect
        label={t("route.paseoChat")}
        value={agentTarget?.agentId ?? ""}
        disabled={disabled}
        options={(choices?.agents ?? []).map((agent) => ({ value: agent.id, label: agent.title }))}
        onValueChange={(agentId) =>
          onChange({ kind: "agent", agentId, sharedHistory: agentTarget?.sharedHistory ?? false })
        }
      />
      <SettingsSwitch
        label={t("route.sharedHistory")}
        hint={t("route.sharedHistoryHint")}
        value={agentTarget?.sharedHistory ?? false}
        disabled={disabled}
        onValueChange={(sharedHistory) => {
          if (agentTarget?.agentId) onChange({ kind: "agent", agentId: agentTarget.agentId, sharedHistory });
        }}
      />
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{t("route.agentNote")}</Text>
    </View>
  );
}

function WorkspaceTargetEditor({
  theme,
  choices,
  target,
  disabled,
  onChange,
}: { target: Extract<Target, { kind: "workspace" }> } & Omit<RouteEditorProps, "target"> & { target: Target }) {
  const { t } = useImI18n();
  const workspaceTarget = target.kind === "workspace" ? target : null;
  const profile = workspaceTarget?.profile;
  // 模型 ID 本身可含斜杠（如 "omp/opencode-zen/big-pickle"）：provider 取首段，其余全部是 model
  const providerValue = profile?.provider ?? "";
  const firstSlash = providerValue.indexOf("/");
  const providerId = firstSlash >= 0 ? providerValue.slice(0, firstSlash) : providerValue;
  const modelId = firstSlash >= 0 ? providerValue.slice(firstSlash + 1) : "";
  const provider = choices?.providers.find((entry) => entry.id === providerId) ?? null;
  const model = provider?.models.find((entry) => entry.id === modelId) ?? null;

  return (
    <View style={{ gap: 8 }}>
      <SettingsSelect
        label={t("route.workspace")}
        value={workspaceTarget?.workspaceId ?? ""}
        disabled={disabled}
        options={(choices?.workspaces ?? []).map((workspace) => ({ value: workspace.id, label: workspace.name }))}
        onValueChange={(workspaceId) =>
          onChange({
            kind: "workspace",
            workspaceId,
            profile: profile ?? { provider: "", modeId: undefined, thinkingOptionId: undefined, systemPrompt: "" },
          })
        }
      />
      <OptionPicker
        theme={theme}
        label={t("route.provider")}
        value={providerId ?? ""}
        disabled={disabled}
        options={(choices?.providers ?? []).map((entry) => ({ value: entry.id, label: entry.label }))}
        onChange={(nextProviderId) => {
          if (!workspaceTarget) return;
          const nextProvider = choices?.providers.find((entry) => entry.id === nextProviderId) ?? null;
          onChange({
            kind: "workspace",
            workspaceId: workspaceTarget.workspaceId,
            profile: {
              provider: `${nextProviderId}/${nextProvider?.models[0]?.id ?? ""}`,
              modeId: undefined,
              thinkingOptionId: undefined,
              systemPrompt: profile?.systemPrompt ?? "",
            },
          });
        }}
      />
      {provider ? (
        <OptionPicker
          theme={theme}
          label={t("route.model")}
          value={modelId ?? ""}
          disabled={disabled}
          options={provider.models.map((entry) => ({ value: entry.id, label: entry.label }))}
          onChange={(nextModelId) => {
            if (!workspaceTarget) return;
            onChange({
              kind: "workspace",
              workspaceId: workspaceTarget.workspaceId,
              profile: {
                provider: `${providerId}/${nextModelId}`,
                modeId: profile?.modeId,
                thinkingOptionId: profile?.thinkingOptionId,
                systemPrompt: profile?.systemPrompt ?? "",
              },
            });
          }}
        />
      ) : null}
      {model && model.modes.length ? (
        <SettingsSelect
          label={t("route.mode")}
          value={profile?.modeId ?? ""}
          disabled={disabled}
          options={[{ value: "", label: t("common.default") }, ...model.modes.map((mode) => ({ value: mode.id, label: mode.label }))]}
          onValueChange={(modeId) => {
            if (!workspaceTarget) return;
            onChange({
              kind: "workspace",
              workspaceId: workspaceTarget.workspaceId,
              profile: {
                provider: providerValue,
                modeId: modeId || undefined,
                thinkingOptionId: profile?.thinkingOptionId,
                systemPrompt: profile?.systemPrompt ?? "",
              },
            });
          }}
        />
      ) : null}
      {model && model.thinking.length ? (
        <SettingsSelect
          label={t("route.thinking")}
          value={profile?.thinkingOptionId ?? ""}
          disabled={disabled}
          options={[{ value: "", label: t("common.default") }, ...model.thinking.map((option) => ({ value: option.id, label: option.label }))]}
          onValueChange={(thinkingOptionId) => {
            if (!workspaceTarget) return;
            onChange({
              kind: "workspace",
              workspaceId: workspaceTarget.workspaceId,
              profile: {
                provider: providerValue,
                modeId: profile?.modeId,
                thinkingOptionId: thinkingOptionId || undefined,
                systemPrompt: profile?.systemPrompt ?? "",
              },
            });
          }}
        />
      ) : null}
      <SettingsInput
        label={t("route.systemPrompt")}
        hint={t("route.systemPromptHint")}
        initialValue={profile?.systemPrompt ?? ""}
        placeholder={t("route.optional")}
        disabled={disabled}
        onChangeText={(systemPrompt) => {
          if (!workspaceTarget) return;
          onChange({
            kind: "workspace",
            workspaceId: workspaceTarget.workspaceId,
            profile: {
              provider: providerValue,
              modeId: profile?.modeId,
              thinkingOptionId: profile?.thinkingOptionId,
              systemPrompt,
            },
          });
        }}
      />
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{t("route.workspaceNote")}</Text>
    </View>
  );
}

/** Destination editor: bind an existing chat or create per-conversation agents
 * in a workspace, for the default route or one conversation override. */
export function RouteEditor({ theme, choices, target, disabled, onChange }: RouteEditorProps) {
  const { t } = useImI18n();
  const kind = target?.kind ?? "none";
  return (
    <View style={{ gap: 8 }}>
      <SettingsSelect
        label={t("route.destinationType")}
        value={kind}
        disabled={disabled}
        options={[
          { value: "none", label: t("route.none") },
          { value: "agent", label: t("route.agent") },
          { value: "workspace", label: t("route.workspaceDestination") },
        ]}
        onValueChange={(value) => {
          if (value === "agent") {
            const first = choices?.agents[0]?.id;
            if (first) onChange({ kind: "agent", agentId: first, sharedHistory: false });
          } else if (value === "workspace") {
            const first = choices?.workspaces[0]?.id;
            const provider = choices?.providers[0];
            if (first && provider) {
              onChange({
                kind: "workspace",
                workspaceId: first,
                profile: { provider: `${provider.id}/${provider.models[0]?.id ?? ""}`, modeId: undefined, thinkingOptionId: undefined, systemPrompt: "" },
              });
            }
          } else {
            onChange(null);
          }
        }}
      />
      {target?.kind === "agent" ? (
        <AgentTargetEditor theme={theme} choices={choices} target={target} disabled={disabled} onChange={onChange} />
      ) : null}
      {target?.kind === "workspace" ? (
        <WorkspaceTargetEditor theme={theme} choices={choices} target={target} disabled={disabled} onChange={onChange} />
      ) : null}
    </View>
  );
}

export function PolicyEditor({
  policy,
  disabled,
  onChange,
}: {
  policy: Policy;
  disabled?: boolean;
  onChange: (policy: Policy) => void;
}) {
  const { t } = useImI18n();
  return (
    <SettingsCard>
      <SettingsSelect
        label={t("policy.directMessages")}
        value={policy.directMessages}
        disabled={disabled}
        options={[
          { value: "operators", label: t("policy.operatorsOnly") },
          { value: "everyone", label: t("policy.everyone") },
        ]}
        onValueChange={(value) => onChange({ ...policy, directMessages: value as Policy["directMessages"] })}
      />
      <SettingsSelect
        label={t("policy.groupTrigger")}
        value={policy.invocation}
        disabled={disabled}
        options={[
          { value: "mentions", label: t("policy.mentions") },
          { value: "all", label: t("policy.allMessages") },
        ]}
        onValueChange={(value) => onChange({ ...policy, invocation: value as Policy["invocation"] })}
      />
      <SettingsSelect
        label={t("policy.groupRequesters")}
        hint={t("policy.groupRequestersHint")}
        value={policy.groupUsers}
        disabled={disabled}
        options={[
          { value: "operators", label: t("policy.operatorsOnly") },
          { value: "admins", label: t("policy.groupAdmins") },
          { value: "everyone", label: t("policy.allMembers") },
        ]}
        onValueChange={(value) => onChange({ ...policy, groupUsers: value as Policy["groupUsers"] })}
      />
      <SettingsSelect
        label={t("policy.groupAdmission")}
        value={policy.groupAdmission}
        disabled={disabled}
        options={[
          { value: "approval", label: t("policy.admissionApproval") },
          { value: "operators", label: t("policy.admissionOperators") },
          { value: "everyone", label: t("policy.admissionEveryone") },
        ]}
        onValueChange={(value) => onChange({ ...policy, groupAdmission: value as Policy["groupAdmission"] })}
      />
      <SettingsInput
        label={t("policy.operators")}
        hint={t("policy.operatorsHint")}
        initialValue={policy.operators.join(", ")}
        placeholder={t("policy.operatorsPlaceholder")}
        disabled={disabled}
        onChangeText={(text) =>
          onChange({
            ...policy,
            operators: text
              .split(/[,，\n]/)
              .map((entry) => entry.trim())
              .filter(Boolean)
              .slice(0, 100),
          })
        }
      />
    </SettingsCard>
  );
}

/** 长列表选择器：宿主自适应菜单选项超高时无法滚动，这里用屏内 ScrollView
 * 自绘（web 滚轮 / 移动触屏均可滚动），仅用于选项较多的下拉。 */
export function OptionPicker({
  theme,
  label,
  value,
  options,
  disabled,
  onChange,
}: {
  theme: { colors: { foreground: string; foregroundMuted: string; accent: string; accentForeground: string; surface1: string; border: string } };
  label: string;
  value: string;
  options: readonly { label: string; value: string }[];
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  const { t } = useImI18n();
  const [open, setOpen] = useState(false);
  const current = options.find((option) => option.value === value);
  return (
    <View>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ expanded: open, disabled }}
        disabled={disabled}
        onPress={() => setOpen((prev) => !prev)}
        style={({ pressed }) => ({
          paddingVertical: 12,
          minHeight: 44,
          justifyContent: "center",
          opacity: disabled ? 0.5 : pressed ? 0.7 : 1,
        })}
      >
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <Text style={{ color: theme.colors.foreground, flex: 1 }}>{label}</Text>
          <Text
            style={{
              color: current ? theme.colors.foreground : theme.colors.foregroundMuted,
              marginRight: 6,
              maxWidth: 200,
            }}
            numberOfLines={1}
          >
            {current?.label ?? t("common.notSelected")}
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted }}>{open ? "▾" : "›"}</Text>
        </View>
      </Pressable>
      {open ? (
        <View
          style={{
            maxHeight: 260,
            borderWidth: 1,
            borderColor: theme.colors.border,
            borderRadius: 8,
            overflow: "hidden",
            backgroundColor: theme.colors.surface1,
          }}
        >
          <ScrollView style={{ maxHeight: 258 }} nestedScrollEnabled>
            {options.map((option) => (
              <Pressable
                key={option.value}
                accessibilityRole="button"
                accessibilityLabel={option.label}
                accessibilityState={{ selected: option.value === value }}
                disabled={disabled}
                onPress={() => {
                  onChange(option.value);
                  setOpen(false);
                }}
                style={({ pressed }) => ({
                  paddingVertical: 11,
                  minHeight: 44,
                  paddingHorizontal: 12,
                  justifyContent: "center",
                  backgroundColor: option.value === value ? theme.colors.accent : pressed ? theme.colors.surface1 : "transparent",
                })}
              >
                <Text
                  style={{
                    color: option.value === value ? theme.colors.accentForeground : theme.colors.foreground,
                  }}
                  numberOfLines={1}
                >
                  {option.label}
                </Text>
              </Pressable>
            ))}
            {options.length === 0 ? (
              <Text style={{ color: theme.colors.foregroundMuted, padding: 10 }}>{t("common.noOptions")}</Text>
            ) : null}
          </ScrollView>
        </View>
      ) : null}
    </View>
  );
}
