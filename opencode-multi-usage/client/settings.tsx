import { useCallback, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  type PluginSurfaceProps,
  type SettingsState,
  useSettings,
  useTranslation,
} from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { accountsSettings } from "../shared/settings";
import { messages } from "./messages";

type ReadySettings = Extract<SettingsState<typeof accountsSettings.schema>, { status: "ready" }>;
type Account = { id: string; label: string; apiKey: string };
type EditorState = {
  mode: "add" | "edit";
  id: string;
  label: string;
  apiKey: string;
  masked: string;
  mountKey: number;
  error: string | null;
};

function createAccountId(): string {
  return `acct_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function AccountsEditor({
  settings,
  theme,
}: {
  settings: ReadySettings;
  theme: PluginSurfaceProps["theme"];
}) {
  const { t } = useTranslation(messages);
  const [editor, setEditor] = useState<EditorState | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const nextMount = useRef(0);

  const styles = useMemo(() => {
    const colors = theme.colors;
    const fontSize = theme.fontSize?.sm ?? 12;
    return {
      message: {
        color: colors.foregroundMuted,
        fontSize,
        marginTop: 8,
        paddingHorizontal: 4,
      },
      error: { color: colors.statusDanger, fontSize, marginTop: 8, paddingHorizontal: 4 },
      pills: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8 },
      pill: {
        borderRadius: 999,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface2,
        paddingHorizontal: 12,
        paddingVertical: 6,
      },
      pillDisabled: { opacity: 0.45 },
      pillDanger: { borderColor: colors.statusDanger },
      pillText: { color: colors.foreground, fontSize, fontWeight: "600" as const },
      pillDangerText: { color: colors.statusDanger },
    };
  }, [theme]);

  const clearFeedback = useCallback(() => {
    setNotice(null);
  }, []);

  function maskApiKey(apiKey: string): string {
    return apiKey.length <= 4
      ? t("settings.maskZero")
      : t("settings.maskSuffix", { last: apiKey.slice(-4) });
  }

  const persist = useCallback(
    async (
      nextAccounts: Account[],
      nextIgnoreLocalOpenCode: boolean,
      successNotice: string,
    ): Promise<boolean> => {
      if (settings.status !== "ready" || settings.saving) return false;
      clearFeedback();
      const ok = await settings.save(
        {
          accounts: nextAccounts.map((account) => ({
            id: account.id,
            label: account.label.trim(),
            apiKey: account.apiKey.trim(),
          })),
          ignoreLocalOpenCode: nextIgnoreLocalOpenCode,
        },
        settings.revision,
      );
      if (!ok) return false;
      setNotice(successNotice);
      void settings.reload();
      return true;
    },
    [clearFeedback, settings],
  );

  const startAdd = useCallback(() => {
    clearFeedback();
    nextMount.current += 1;
    setEditor({
      mode: "add",
      id: createAccountId(),
      label: "",
      apiKey: "",
      masked: "",
      mountKey: nextMount.current,
      error: null,
    });
  }, [clearFeedback]);

  const startEdit = useCallback(
    (account: Account) => {
      clearFeedback();
      nextMount.current += 1;
      setEditor({
        mode: "edit",
        id: account.id,
        label: account.label,
        apiKey: "",
        masked: maskApiKey(account.apiKey),
        mountKey: nextMount.current,
        error: null,
      });
    },
    [clearFeedback, t, maskApiKey],
  );

  const updateEditor = useCallback((patch: { label?: string; apiKey?: string }) => {
    setEditor((current) => (current ? { ...current, ...patch, error: null } : current));
  }, []);

  const commitEditor = useCallback(async () => {
    if (!editor || settings.status !== "ready") return;
    const existing =
      editor.mode === "edit"
        ? settings.values.accounts.find((account) => account.id === editor.id)
        : undefined;
    const fail = (message: string) => {
      setEditor((current) => (current ? { ...current, error: message } : current));
    };
    if (editor.mode === "edit" && !existing) return fail(t("settings.errorKeyRequired"));
    const label = editor.label.trim();
    if (label.length > 80) return fail(t("settings.errorLabelTooLong"));
    const apiKey = editor.apiKey.trim() || existing?.apiKey || "";
    if (!apiKey) return fail(t("settings.errorKeyRequired"));
    if (apiKey.length > 512) return fail(t("settings.errorKeyTooLong"));
    const others = settings.values.accounts.filter((account) => account.id !== editor.id);
    if (others.some((account) => account.apiKey === apiKey)) {
      return fail(t("settings.errorKeyDuplicate"));
    }
    const nextAccount: Account = { id: editor.id, label, apiKey };
    const nextAccounts = existing
      ? settings.values.accounts.map((account) =>
          account.id === editor.id ? nextAccount : account,
        )
      : [...settings.values.accounts, nextAccount];
    const ok = await persist(
      nextAccounts,
      settings.values.ignoreLocalOpenCode,
      existing ? t("settings.updated") : t("settings.added"),
    );
    if (ok) setEditor(null);
  }, [editor, persist, settings, t]);

  const removeAccount = useCallback(
    async (id: string) => {
      if (settings.status !== "ready" || settings.saving) return;
      const nextAccounts = settings.values.accounts.filter((account) => account.id !== id);
      const ok = await persist(
        nextAccounts,
        settings.values.ignoreLocalOpenCode,
        t("settings.removed"),
      );
      if (ok) setEditor((current) => (current?.id === id ? null : current));
    },
    [persist, settings, t],
  );

  const setIgnoreLocalOpenCode = useCallback(
    async (value: boolean) => {
      if (settings.status !== "ready" || settings.saving) return;
      await persist(settings.values.accounts, value, t("settings.toggleSaved"));
    },
    [persist, settings, t],
  );

  const busy = settings.saving;
  const saveError = settings.saveError
    ? t("settings.saveFailed", { error: settings.saveError })
    : null;
  const editorError = editor?.error ?? undefined;

  return (
    <>
      <SettingsSection title={t("settings.localSection")}>
        <SettingsCard>
          <SettingsSwitch
            label={t("settings.ignoreLabel")}
            hint={t("settings.ignoreHint")}
            value={settings.values.ignoreLocalOpenCode}
            onValueChange={(value) => {
              void setIgnoreLocalOpenCode(value);
            }}
            disabled={busy}
          />
          <SettingsRow
            label={t("settings.builtinNoteLabel")}
            hint={t("settings.builtinNoteHint")}
          />
        </SettingsCard>
      </SettingsSection>

      {editor ? (
        <SettingsSection title={editor.mode === "add" ? t("settings.addTitle") : t("settings.editTitle")}>
          <SettingsCard>
            <SettingsInput
              key={`label-${editor.mountKey}`}
              label={t("settings.labelLabel")}
              hint={t("settings.labelHint")}
              placeholder={t("settings.labelPlaceholder")}
              initialValue={editor.label}
              onChangeText={(label) => updateEditor({ label })}
              disabled={busy}
            />
            <SettingsInput
              key={`key-${editor.mountKey}`}
              label={t("settings.keyLabel")}
              hint={
                editor.mode === "edit"
                  ? t("settings.keyEditHint", { masked: editor.masked })
                  : t("settings.keyAddHint")
              }
              placeholder={
                editor.mode === "edit"
                  ? t("settings.keyPlaceholderEdit")
                  : t("settings.keyPlaceholderAdd")
              }
              initialValue={editor.apiKey}
              secureTextEntry
              onChangeText={(apiKey) => updateEditor({ apiKey })}
              disabled={busy}
              error={editorError}
            />
            <SettingsAction
              label={
                editor.mode === "add" ? t("settings.confirmAdd") : t("settings.confirmEdit")
              }
              actionLabel={editor.mode === "add" ? t("common.add") : t("common.save")}
              onPress={() => {
                void commitEditor();
              }}
              disabled={busy}
            />
            <SettingsAction
              label={t("settings.cancelEdit")}
              actionLabel={t("common.cancel")}
              onPress={() => setEditor(null)}
              disabled={busy}
            />
          </SettingsCard>
        </SettingsSection>
      ) : null}

      <SettingsSection title={t("settings.accountsSection")}>
        <SettingsCard>
          {settings.values.accounts.length === 0 ? (
            <SettingsRow label={t("settings.emptyLabel")} hint={t("settings.emptyHint")} />
          ) : null}
          {settings.values.accounts.map((account, index) => (
            <SettingsRow
              key={account.id}
              label={account.label || t("settings.unnamed", { number: index + 1 })}
              hint={maskApiKey(account.apiKey)}
            >
              <View style={styles.pills}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`${t("common.edit")} ${account.label || index + 1}`}
                  disabled={busy || editor !== null}
                  onPress={() => startEdit(account)}
                  style={[styles.pill, busy || editor !== null ? styles.pillDisabled : null]}
                >
                  <Text style={styles.pillText}>{t("common.edit")}</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`${t("common.remove")} ${account.label || index + 1}`}
                  disabled={busy || editor !== null}
                  onPress={() => {
                    void removeAccount(account.id);
                  }}
                  style={[
                    styles.pill,
                    styles.pillDanger,
                    busy || editor !== null ? styles.pillDisabled : null,
                  ]}
                >
                  <Text style={[styles.pillText, styles.pillDangerText]}>{t("common.remove")}</Text>
                </Pressable>
              </View>
            </SettingsRow>
          ))}
          <SettingsAction
            label={
              editor
                ? t("settings.addEditError")
                : t("settings.emptyHint")
            }
            actionLabel={t("common.add")}
            onPress={startAdd}
            disabled={busy || editor !== null}
          />
        </SettingsCard>
        {saveError ? (
          <Text accessibilityRole="alert" style={styles.error}>
            {saveError}
          </Text>
        ) : null}
        {notice && !saveError ? <Text style={styles.message}>{notice}</Text> : null}
      </SettingsSection>

      <SettingsSection title={t("settings.refreshSection")}>
        <SettingsCard>
          <SettingsRow label={t("settings.autoRefreshLabel")} hint={t("settings.autoRefreshHint")} />
          <SettingsRow
            label={t("settings.manualRefreshLabel")}
            hint={t("settings.manualRefreshHint")}
          />
        </SettingsCard>
      </SettingsSection>
    </>
  );
}

export function AccountsSettingsScreen({ theme }: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const settings = useSettings(accountsSettings);

  if (settings.status === "loading") {
    return (
      <SettingsSection title={t("settings.title")}>
        <SettingsCard>
          <SettingsRow label={t("settings.loading")} hint={t("settings.loadingHint")} />
        </SettingsCard>
      </SettingsSection>
    );
  }

  if (settings.status === "error" || settings.status === "invalid") {
    const invalid = settings.status === "invalid";
    return (
      <SettingsSection title={t("settings.title")}>
        <SettingsCard>
          <SettingsRow
            label={invalid ? t("settings.invalidTitle") : t("settings.errorTitle")}
            hint={invalid ? t("settings.invalidHint") : t("settings.errorHint")}
            error={settings.error}
          />
          <SettingsAction
            label={t("settings.errorHint")}
            actionLabel={t("common.retry")}
            onPress={() => {
              void settings.reload();
            }}
          />
          {invalid ? (
            <SettingsAction
              label={t("settings.resetConfirmHint")}
              actionLabel={t("common.reset")}
              onPress={() => {
                void settings.reset();
              }}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>
    );
  }

  return <AccountsEditor settings={settings} theme={theme} />;
}
