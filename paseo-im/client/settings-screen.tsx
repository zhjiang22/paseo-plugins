import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useSettings } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsInput, SettingsSection, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { ScrollView, Text, View, type ViewStyle } from "react-native";
import { imSettings, type ImSettings } from "../shared/settings.ts";
import { useImI18n, type LocalePreference } from "./i18n.ts";
import { useLocalePreference } from "./locale-preference.ts";
import { PushButton } from "./controls.tsx";
import { rawErrorMessage, translateErrorMessage } from "./error-text.ts";
import { clearSettingsFormDraft, readSettingsFormDraft, writeSettingsFormDraft } from "./settings-draft-store.ts";
import {
  NUMERIC_FIELDS,
  applySettingsDraft,
  dirtySettingsFields,
  sameSettingsValues,
  validateSettingsDrafts,
  type NumericKey,
} from "./settings-diff.ts";

const IMAGE_FIELD_KEYS: readonly NumericKey[] = [
  "imageMaxDownloadMb",
  "imageMaxSingleMb",
  "imageMaxTotalMb",
  "imageMaxCount",
  "attachmentTtlHours",
];
const IMAGE_FIELDS = IMAGE_FIELD_KEYS.map((key) => NUMERIC_FIELDS.find((field) => field.key === key)!);
const FLOW_FIELDS = [NUMERIC_FIELDS.find((field) => field.key === "deferTimeoutMinutes")!];

type SettingsOutcome =
  | { kind: "saved" }
  | { kind: "failed" }
  | { kind: "error"; text: string }
  | null;

function GlobalSettingsForm({
  theme,
  layout,
  hostId,
  values,
  revision,
  saving,
  saveError,
  save,
}: {
  theme: PluginSurfaceProps["theme"];
  layout: PluginSurfaceProps["layout"];
  hostId: string;
  values: ImSettings;
  revision: string;
  saving: boolean;
  saveError: string | null;
  save: (values: ImSettings, revision: string) => Promise<boolean>;
}) {
  const { t } = useImI18n();
  const draftsFrom = (source: ImSettings) =>
    Object.fromEntries(NUMERIC_FIELDS.map((field) => [field.key, String(source[field.key])])) as Record<NumericKey, string>;
  const storedDraft = readSettingsFormDraft(hostId);
  const [base, setBase] = useState<{ values: ImSettings; revision: string }>(
    () => storedDraft?.base ?? { values, revision },
  );
  const [drafts, setDrafts] = useState<Record<NumericKey, string>>(
    () => storedDraft?.drafts ?? draftsFrom(values),
  );
  const [busyMode, setBusyMode] = useState<"queue" | "steer">(storedDraft?.busyMode ?? values.busyMode);
  const [outcome, setOutcome] = useState<SettingsOutcome>(null);
  const [submitting, setSubmitting] = useState(false);
  const [resetKey, setResetKey] = useState(0);
  const [conflict, setConflict] = useState(storedDraft?.conflict ?? false);
  const selfSaveRef = useRef<{ revision: string; values: ImSettings } | null>(null);

  const validation = validateSettingsDrafts(drafts);
  const parsed = validation.parsed;
  const errors: Partial<Record<NumericKey, string>> = {};
  for (const field of NUMERIC_FIELDS) {
    const error = validation.errors[field.key];
    if (!error) continue;
    errors[field.key] =
      error.code === "invalidNumber"
        ? t("settings.invalidNumber")
        : error.code === "notInteger"
          ? t("settings.notInteger")
          : t("settings.outOfRange", { min: error.min, max: error.max });
  }
  const hasErrors = validation.hasErrors;
  const dirtyState = dirtySettingsFields(base.values, drafts, parsed, busyMode);
  const dirtyNumericKeys = dirtyState.numeric;
  const busyDirty = dirtyState.busy;
  const dirty = dirtyState.dirty;
  const disabled = saving || submitting || conflict;

  // Keep drafts across external updates unless the user has local edits; then
  // surface a conflict so the user reloads instead of silently overwriting the
  // other client's change.
  useEffect(() => {
    if (revision === base.revision) return;
    const selfSave = selfSaveRef.current;
    if (
      selfSave &&
      selfSave.revision === base.revision &&
      sameSettingsValues(selfSave.values, base.values) &&
      sameSettingsValues(values, selfSave.values)
    ) {
      // Host acknowledgement of our own save: adopt the new revision without
      // resetting local edits or clearing the "saved" confirmation.
      selfSaveRef.current = null;
      setBase((current) => ({ ...current, revision }));
      setConflict(false);
      if (!dirty) {
        setDrafts(draftsFrom(values));
        setBusyMode(values.busyMode);
      }
      return;
    }
    if (selfSave) selfSaveRef.current = null;
    if (dirty) {
      setConflict(true);
      return;
    }
    setBase({ values, revision });
    setDrafts(draftsFrom(values));
    setBusyMode(values.busyMode);
    setResetKey((key) => key + 1);
    setConflict(false);
    setOutcome(null);
  }, [revision, values, base.revision, base.values, drafts, busyMode, dirty]);

  // Preserve dirty drafts across host tab switches / remounts, scoped per host.
  useEffect(() => {
    if (dirty || conflict) {
      writeSettingsFormDraft(hostId, { base, drafts, busyMode, conflict });
    } else {
      clearSettingsFormDraft(hostId);
    }
  }, [hostId, base, drafts, busyMode, conflict, dirty]);

  const reloadLatest = () => {
    setBase({ values, revision });
    setDrafts(draftsFrom(values));
    setBusyMode(values.busyMode);
    setResetKey((key) => key + 1);
    setConflict(false);
    setOutcome(null);
    clearSettingsFormDraft(hostId);
  };

  const feedbackTone: "ok" | "error" | null =
    outcome?.kind === "saved" ? "ok" : outcome?.kind === "failed" || outcome?.kind === "error" ? "error" : null;
  const failedDetail =
    outcome?.kind === "failed"
      ? saveError
        ? translateErrorMessage(t, saveError)
        : t("common.unknownReason")
      : null;
  const feedbackText = conflict
    ? t("settings.conflict")
    : outcome?.kind === "saved"
      ? t("settings.saved")
      : outcome?.kind === "failed"
        ? t("settings.saveFailed", { error: failedDetail ?? t("common.unknownReason") })
        : outcome?.kind === "error"
          ? t("settings.saveFailed", { error: outcome.text })
          : dirty
            ? t("settings.unsaved")
            : "";
  const feedbackColor =
    conflict || feedbackTone === "error"
      ? theme.colors.statusDanger
      : feedbackTone === "ok"
        ? theme.colors.statusSuccess
        : theme.colors.foregroundMuted;

  const commit = async () => {
    if (hasErrors || !dirty || conflict) return;
    setSubmitting(true);
    setOutcome(null);
    const targetRevision = base.revision;
    const payload = applySettingsDraft(base.values, dirtyNumericKeys, parsed, busyMode);
    try {
      const ok = await save(payload, targetRevision);
      if (ok) {
        selfSaveRef.current = { revision: targetRevision, values: payload };
        setBase({ values: payload, revision: targetRevision });
        setDrafts(draftsFrom(payload));
        setBusyMode(payload.busyMode);
        setOutcome({ kind: "saved" });
        clearSettingsFormDraft(hostId);
      } else {
        selfSaveRef.current = null;
        setOutcome({ kind: "failed" });
      }
    } catch (cause) {
      selfSaveRef.current = null;
      setOutcome({ kind: "error", text: rawErrorMessage(cause) });
    } finally {
      setSubmitting(false);
    }
  };

  const discard = () => {
    setDrafts(draftsFrom(base.values));
    setBusyMode(base.values.busyMode);
    setResetKey((key) => key + 1);
    setOutcome(null);
    clearSettingsFormDraft(hostId);
  };

  const renderInputs = (fields: readonly (typeof NUMERIC_FIELDS)[number][]) =>
    fields.map((field) => (
      <SettingsInput
        key={`${field.key}-${resetKey}`}
        label={t(field.labelKey)}
        hint={t(field.hintKey)}
        error={errors[field.key] ?? null}
        initialValue={drafts[field.key]}
        disabled={disabled}
        onChangeText={(text) => {
          setDrafts((current) => ({ ...current, [field.key]: text }));
          if (outcome) setOutcome(null);
        }}
      />
    ));

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <View
        style={{
          zIndex: 20,
          borderBottomWidth: 1,
          borderBottomColor: theme.colors.border,
          backgroundColor: theme.colors.surface0,
          // RN ViewStyle omits web sticky positioning; the host scroll container needs it.
          ...({ position: "sticky", top: 0 } as unknown as ViewStyle),
        }}
      >
        <View
          style={{
            width: "100%",
            maxWidth: 960,
            alignSelf: "center",
            paddingHorizontal: layout.compact ? 12 : 20,
            paddingVertical: 10,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            flexWrap: "wrap",
          }}
        >
          <Text accessibilityLiveRegion="polite" style={{ color: feedbackColor, fontSize: 13, flexGrow: 1, minWidth: 160 }}>
            {feedbackText}
          </Text>
          <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap", flexShrink: 0 }}>
            {conflict ? (
              <PushButton
                theme={theme}
                label={t("settings.reloadLatest")}
                variant="primary"
                onPress={reloadLatest}
                minWidth={160}
              />
            ) : (
              <>
                <PushButton
                  theme={theme}
                  label={disabled ? t("common.saving") : t("common.save")}
                  variant="primary"
                  onPress={() => void commit()}
                  disabled={!dirty || hasErrors || disabled}
                  minWidth={88}
                />
                <PushButton
                  theme={theme}
                  label={t("settings.discard")}
                  onPress={discard}
                  disabled={!dirty || disabled}
                  minWidth={160}
                />
              </>
            )}
          </View>
        </View>
      </View>
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{
          padding: layout.compact ? 12 : 20,
          paddingBottom: layout.compact ? 20 : 24,
          gap: 12,
          width: "100%",
          maxWidth: 960,
          alignSelf: "center",
        }}
      >
        <SettingsSection title={t("settings.imagesTitle")}>
          <SettingsCard>{renderInputs(IMAGE_FIELDS)}</SettingsCard>
        </SettingsSection>
        <SettingsSection title={t("settings.flowTitle")}>
          <SettingsCard>
            <SettingsSelect
              label={t("settings.busyBehavior")}
              hint={t("settings.busyBehaviorHint")}
              value={busyMode}
              disabled={disabled}
              options={[
                { value: "queue", label: t("settings.busyQueue") },
                { value: "steer", label: t("settings.busySteer") },
              ]}
              onValueChange={(value) => {
                setBusyMode(value as "queue" | "steer");
                if (outcome) setOutcome(null);
              }}
            />
            {renderInputs(FLOW_FIELDS)}
          </SettingsCard>
        </SettingsSection>
      </ScrollView>
    </View>
  );
}

function GlobalSettingsSection({
  theme,
  layout,
  hostId,
}: {
  theme: PluginSurfaceProps["theme"];
  layout: PluginSurfaceProps["layout"];
  hostId: string;
}) {
  const { t } = useImI18n();
  const settings = useSettings(imSettings);
  if (settings.status !== "ready") {
    const message =
      settings.status === "loading"
        ? t("settings.loading")
        : `${t("settings.unavailable")}${settings.error ? `: ${translateErrorMessage(t, settings.error)}` : ""}`;
    return (
      <ScrollView
        style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
        contentContainerStyle={{
          padding: layout.compact ? 12 : 20,
          gap: 12,
          width: "100%",
          maxWidth: 960,
          alignSelf: "center",
        }}
      >
        <SettingsSection title={t("settings.title")}>
          <SettingsCard>
            <Text style={{ color: theme.colors.foregroundMuted }}>{message}</Text>
          </SettingsCard>
        </SettingsSection>
      </ScrollView>
    );
  }
  return (
    <GlobalSettingsForm
      theme={theme}
      layout={layout}
      hostId={hostId}
      values={settings.values}
      revision={settings.revision}
      saving={settings.saving}
      saveError={settings.saveError}
      save={settings.save}
    />
  );
}

function LanguageSection({ theme }: { theme: PluginSurfaceProps["theme"] }) {
  const { t } = useImI18n();
  const [preference, setPreference] = useLocalePreference();
  return (
    <SettingsSection title={t("language.title")}>
      <SettingsCard>
        <SettingsSelect
          label={t("language.label")}
          hint={t("language.hint")}
          value={preference}
          options={[
            { value: "auto", label: t("language.auto") },
            { value: "en", label: t("language.en") },
            { value: "zh-CN", label: t("language.zh") },
          ]}
          onValueChange={(value) => setPreference(value as LocalePreference)}
        />
      </SettingsCard>
    </SettingsSection>
  );
}

export function ImSettingsScreen({ theme, layout, host }: PluginSurfaceProps) {
  return <GlobalSettingsSection theme={theme} layout={layout} hostId={host.id} />;
}

export function ImLanguageScreen({ theme, layout }: PluginSurfaceProps) {
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{
        padding: layout.compact ? 12 : 20,
        gap: 12,
        width: "100%",
        maxWidth: 960,
        alignSelf: "center",
      }}
    >
      <LanguageSection theme={theme} />
    </ScrollView>
  );
}
