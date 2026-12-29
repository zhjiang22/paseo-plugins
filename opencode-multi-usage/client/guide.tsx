import type { ReactNode } from "react";
import { useMemo } from "react";
import { StyleSheet, Text, View } from "react-native";
import { type PluginSurfaceProps, useTranslation } from "@getpaseo/plugin/client";
import {
  ExternalLink,
  SettingsCard,
  SettingsRow,
  SettingsSection,
} from "@getpaseo/plugin/client/ui";
import { messages } from "./messages";

type Theme = PluginSurfaceProps["theme"];

function makeStyles(theme: Theme) {
  const c = theme.colors;
  const f = theme.fontSize;
  const sm = f?.sm ?? 12;
  const base = f?.base ?? 14;
  const lg = f?.lg ?? 16;
  return StyleSheet.create({
    sectionBody: { padding: 16, gap: 12 },
    stepTitle: { color: c.foreground, fontSize: base, fontWeight: "700" },
    body: { color: c.foregroundMuted, fontSize: base, lineHeight: base * 1.5 },
    small: { color: c.foregroundMuted, fontSize: sm, lineHeight: sm * 1.45 },
    accent: { color: c.accent, fontWeight: "600" },
    link: { color: c.accent, fontSize: base, fontWeight: "600" },
    flow: { flexDirection: "row", flexWrap: "wrap", alignItems: "stretch", gap: 8 },
    flowItem: { flexDirection: "row", alignItems: "center", gap: 8, flexGrow: 1, minWidth: 120 },
    flowCard: {
      flex: 1,
      minHeight: 92,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: c.border,
      backgroundColor: c.surface2,
      padding: 12,
      gap: 4,
    },
    flowNumber: { color: c.accent, fontSize: sm, fontWeight: "700" },
    flowTitle: { color: c.foreground, fontSize: base, fontWeight: "600" },
    arrow: { color: c.foregroundMuted, fontSize: lg },
    mock: {
      borderRadius: 12,
      borderWidth: 1,
      borderColor: c.border,
      backgroundColor: c.surface2,
      overflow: "hidden",
    },
    mockBar: {
      flexDirection: "row",
      alignItems: "center",
      gap: 6,
      paddingHorizontal: 12,
      paddingVertical: 8,
      backgroundColor: c.surface1,
      borderBottomWidth: 1,
      borderBottomColor: c.border,
    },
    dot: { width: 8, height: 8, borderRadius: 4, backgroundColor: c.foregroundMuted },
    mockUrl: { color: c.foregroundMuted, fontSize: sm, marginLeft: 4, flexShrink: 1 },
    mockBody: { padding: 14, gap: 10 },
    rowBetween: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
    chips: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
    chip: {
      borderRadius: 999,
      backgroundColor: c.surface1,
      borderWidth: 1,
      borderColor: c.border,
      paddingHorizontal: 10,
      paddingVertical: 4,
    },
    chipActive: { backgroundColor: c.accent, borderColor: c.accent },
    chipText: { color: c.foregroundMuted, fontSize: sm },
    chipTextActive: { color: c.accentForeground, fontWeight: "600" },
    mockLabel: { color: c.foreground, fontSize: base, fontWeight: "600" },
    mockMuted: { color: c.foregroundMuted, fontSize: sm },
    keyLine: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 8,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: c.border,
      backgroundColor: c.surface0,
      paddingHorizontal: 10,
      paddingVertical: 8,
    },
    keyText: { color: c.foreground, fontSize: sm, letterSpacing: 1, flexShrink: 1 },
    primaryButton: {
      borderRadius: 8,
      backgroundColor: c.accent,
      paddingHorizontal: 10,
      paddingVertical: 6,
    },
    primaryButtonText: { color: c.accentForeground, fontSize: sm, fontWeight: "600" },
    rowItem: {
      flexDirection: "row",
      alignItems: "center",
      justifyContent: "space-between",
      gap: 10,
      borderRadius: 8,
      backgroundColor: c.surface1,
      paddingHorizontal: 10,
      paddingVertical: 8,
    },
    rowText: { color: c.foreground, fontSize: sm, flexShrink: 1 },
    rowValue: { color: c.foregroundMuted, fontSize: sm },
    pill: {
      borderRadius: 999,
      borderWidth: 1,
      borderColor: c.border,
      backgroundColor: c.surface0,
      paddingHorizontal: 8,
      paddingVertical: 3,
    },
    pillText: { color: c.foregroundMuted, fontSize: sm, fontWeight: "600" },
    meterRow: { gap: 4 },
    meterHeader: { flexDirection: "row", justifyContent: "space-between", gap: 8 },
    meterLabel: { color: c.foreground, fontSize: sm },
    meterPct: { color: c.foregroundMuted, fontSize: sm, fontWeight: "600" },
    meterTrack: { height: 7, borderRadius: 999, backgroundColor: c.surface1, overflow: "hidden" },
    columns: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
    column: {
      flexGrow: 1,
      minWidth: 128,
      borderRadius: 10,
      borderWidth: 1,
      borderColor: c.border,
      backgroundColor: c.surface1,
      padding: 12,
      gap: 6,
    },
    columnLabel: { color: c.foregroundMuted, fontSize: sm },
    columnValue: { color: c.foreground, fontSize: base, fontWeight: "600" },
    bulletRow: { flexDirection: "row", gap: 8, alignItems: "flex-start" },
    bullet: { color: c.accent, fontSize: base, fontWeight: "700" },
    bulletText: { color: c.foregroundMuted, fontSize: base, lineHeight: base * 1.5, flex: 1 },
  });
}

export function GuideSettingsScreen({ theme }: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const styles = useMemo(() => makeStyles(theme), [theme]);

  function MockWindow({ children }: { children: ReactNode }) {
    return (
      <View style={styles.mock}>
        <View style={styles.mockBar}>
          <View style={styles.dot} />
          <View style={styles.dot} />
          <View style={styles.dot} />
          <Text style={styles.mockUrl}>opencode.ai/console</Text>
        </View>
        <View style={styles.mockBody}>{children}</View>
      </View>
    );
  }

  function FlowStrip() {
    const steps = [
      { number: "1", title: t("guide.step1Title"), detail: t("guide.step1Detail") },
      { number: "2", title: t("guide.step2Title"), detail: t("guide.step2Detail") },
      { number: "3", title: t("guide.step3Title"), detail: t("guide.step3Detail") },
    ];
    return (
      <View style={styles.flow}>
        {steps.map((step, index) => (
          <View key={step.number} style={styles.flowItem}>
            <View style={styles.flowCard}>
              <Text style={styles.flowNumber}>{t("common.steps", { number: step.number })}</Text>
              <Text style={styles.flowTitle}>{step.title}</Text>
              <Text style={styles.mockMuted}>{step.detail}</Text>
            </View>
            {index < steps.length - 1 ? <Text style={styles.arrow}>→</Text> : null}
          </View>
        ))}
      </View>
    );
  }

  function ConsoleMock() {
    return (
      <MockWindow>
        <View style={styles.rowBetween}>
          <Text style={styles.mockLabel}>{t("guide.consoleName")}</Text>
          <View style={styles.chip}>
            <Text style={styles.chipText}>Go</Text>
          </View>
        </View>
        <View style={styles.chips}>
          <View style={[styles.chip, styles.chipActive]}>
            <Text style={[styles.chipText, styles.chipTextActive]}>{t("guide.consoleKeysTab")}</Text>
          </View>
          <View style={styles.chip}>
            <Text style={styles.chipText}>{t("guide.consoleUsageTab")}</Text>
          </View>
        </View>
        <View style={styles.keyLine}>
          <Text style={styles.keyText}>sk-••••••••••••</Text>
          <View style={styles.primaryButton}>
            <Text style={styles.primaryButtonText}>{t("guide.consoleCreateKey")}</Text>
          </View>
        </View>
        <Text style={styles.mockMuted}>{t("guide.consoleMockHint")}</Text>
      </MockWindow>
    );
  }

  function AddAccountMock() {
    return (
      <MockWindow>
        <Text style={styles.mockMuted}>{t("guide.addMockPath")}</Text>
        <View style={styles.rowItem}>
          <Text style={styles.rowText}>github</Text>
          <Text style={styles.rowValue}>••••••••a1b2</Text>
          <View style={styles.pill}>
            <Text style={styles.pillText}>{t("common.edit")}</Text>
          </View>
        </View>
        <View style={styles.rowItem}>
          <Text style={styles.accent}>{t("guide.addMockNew")}</Text>
          <View style={styles.pill}>
            <Text style={styles.pillText}>{t("guide.addMockButton")}</Text>
          </View>
        </View>
        <View style={styles.keyLine}>
          <Text style={styles.keyText}>{t("guide.addMockPlaceholder")}</Text>
        </View>
        <Text style={styles.mockMuted}>{t("guide.addMockHint")}</Text>
      </MockWindow>
    );
  }

  function MeterRow({ label, pct, color }: { label: string; pct: number; color: string }) {
    return (
      <View style={styles.meterRow}>
        <View style={styles.meterHeader}>
          <Text style={styles.meterLabel}>{label}</Text>
          <Text style={styles.meterPct}>{pct}%</Text>
        </View>
        <View style={styles.meterTrack}>
          <View style={{ height: 7, width: `${pct}%`, backgroundColor: color }} />
        </View>
      </View>
    );
  }

  function UsageMock() {
    return (
      <MockWindow>
        <View style={styles.rowBetween}>
          <View>
            <Text style={styles.mockLabel}>{t("guide.usageSource")}</Text>
            <Text style={styles.mockMuted}>{t("guide.usageAccount", { name: "github" })}</Text>
          </View>
          <View style={styles.pill}>
            <Text style={styles.pillText}>{t("common.refresh")}</Text>
          </View>
        </View>
        <MeterRow label={t("guide.usageRolling")} pct={24} color={theme.colors.statusSuccess} />
        <MeterRow label={t("guide.usageWeekly")} pct={76} color={theme.colors.statusWarning} />
        <MeterRow label={t("guide.usageMonthly")} pct={41} color={theme.colors.accent} />
        <Text style={styles.mockMuted}>{t("guide.usageMockHint")}</Text>
      </MockWindow>
    );
  }

  function DedupeMock() {
    return (
      <View style={styles.columns}>
        <View style={styles.column}>
          <Text style={styles.columnLabel}>{t("guide.dedupeBuiltinLabel")}</Text>
          <Text style={styles.columnValue}>{t("guide.dedupeBuiltinValue")}</Text>
          <Text style={styles.mockMuted}>{t("guide.dedupeBuiltinHint")}</Text>
          <View style={[styles.pill, { borderColor: theme.colors.statusWarning }]}>
            <Text style={[styles.pillText, { color: theme.colors.statusWarning }]}>
              {t("guide.dedupeBuiltinPill")}
            </Text>
          </View>
        </View>
        <View style={styles.column}>
          <Text style={styles.columnLabel}>{t("guide.dedupePluginLabel")}</Text>
          <Text style={styles.columnValue}>{t("guide.dedupePluginValue")}</Text>
          <Text style={styles.mockMuted}>{t("guide.dedupePluginHint")}</Text>
          <View style={[styles.pill, { borderColor: theme.colors.statusSuccess }]}>
            <Text style={[styles.pillText, { color: theme.colors.statusSuccess }]}>
              {t("guide.dedupePluginPill")}
            </Text>
          </View>
        </View>
      </View>
    );
  }

  function Bullet({ children }: { children: ReactNode }) {
    return (
      <View style={styles.bulletRow}>
        <Text style={styles.bullet}>•</Text>
        <Text style={styles.bulletText}>{children}</Text>
      </View>
    );
  }

  return (
    <>
      <SettingsSection title={t("guide.flowSection")}>
        <SettingsCard>
          <View style={styles.sectionBody}>
            <Text style={styles.stepTitle}>{t("guide.introTitle")}</Text>
            <FlowStrip />
            <Text style={styles.body}>{t("guide.introBody")}</Text>
          </View>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("guide.section1Title")}>
        <SettingsCard>
          <View style={styles.sectionBody}>
            <Text style={styles.body}>{t("guide.section1Body")}</Text>
            <ConsoleMock />
            <ExternalLink
              href="https://opencode.ai/console"
              accessibilityLabel={t("guide.openConsoleA11y")}
            >
              <Text style={styles.link}>{t("guide.openConsole")}</Text>
            </ExternalLink>
          </View>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("guide.section2Title")}>
        <SettingsCard>
          <View style={styles.sectionBody}>
            <Text style={styles.body}>{t("guide.section2Body")}</Text>
            <AddAccountMock />
            <Text style={styles.small}>{t("guide.section2Small")}</Text>
          </View>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("guide.section3Title")}>
        <SettingsCard>
          <View style={styles.sectionBody}>
            <Text style={styles.body}>{t("guide.section3Body")}</Text>
            <UsageMock />
            <Bullet>{t("guide.usageBulletPoll")}</Bullet>
            <Bullet>{t("guide.usageBulletLag")}</Bullet>
          </View>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("guide.section4Title")}>
        <SettingsCard>
          <View style={styles.sectionBody}>
            <Text style={styles.body}>{t("guide.section4Body")}</Text>
            <DedupeMock />
            <Bullet>{t("guide.bulletIgnoreOn")}</Bullet>
            <Bullet>{t("guide.bulletIgnoreOff")}</Bullet>
            <Bullet>{t("guide.bulletDuplicate")}</Bullet>
            <Bullet>{t("guide.bulletNoLocal")}</Bullet>
            <Bullet>{t("guide.bulletMatching")}</Bullet>
            <Bullet>{t("guide.bulletBuiltin")}</Bullet>
          </View>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("guide.troubleshootingTitle")}>
        <SettingsCard>
          <SettingsRow
            label={t("guide.trouble401Label")}
            hint={t("guide.trouble401Hint")}
          />
          <SettingsRow
            label={t("guide.trouble403Label")}
            hint={t("guide.trouble403Hint")}
          />
          <SettingsRow
            label={t("guide.troubleMissingLabel")}
            hint={t("guide.troubleMissingHint")}
          />
          <SettingsRow
            label={t("guide.troubleStaleLabel")}
            hint={t("guide.troubleStaleHint")}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title={t("guide.lifecycleTitle")}>
        <SettingsCard>
          <SettingsRow
            label={t("guide.lifecycleSettingsLabel")}
            hint={t("guide.lifecycleSettingsHint")}
          />
          <SettingsRow
            label={t("guide.lifecycleCodeLabel")}
            hint={t("guide.lifecycleCodeHint")}
          />
        </SettingsCard>
      </SettingsSection>
    </>
  );
}
