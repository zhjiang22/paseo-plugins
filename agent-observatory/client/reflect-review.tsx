import { useEffect, useRef, useState } from "react";
import { AppState, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { copyText, useToast } from "@getpaseo/plugin/client/react-native";
import { checkReflection, type InsightJob, type ReflectionCheck } from "../shared/insights";
import { t } from "../shared/text";
import { Banner, Button, Sheet, fontSize, radius, space } from "./kit";
import { PaneLabel } from "./ui";
import { isForeground, useForeground } from "./use-foreground";

function description(check: ReflectionCheck) {
  if (check.status === "current") return t("reflect.reviewCurrent");
  const reason = {
    ended: t("reflect.reviewEnded"), turn: t("reflect.reviewTurn"), goal: t("reflect.reviewGoal"),
    recovered: t("reflect.reviewRecovered"), unavailable: t("reflect.reviewUnavailable"),
    missing: t("reflect.reviewMissing"), activity: t("reflect.reviewActivity"), state: t("reflect.reviewState"),
  };
  const status = check.status === "stale" ? t("reflect.reviewStale") : t("reflect.reviewUncertain");
  return status + " · " + reason[check.reason];
}

/** Only an explicit press can check or copy. Never cache a positive check across views or user actions. */
export function ReflectionReview({ job, theme }: { job: InsightJob; theme: PluginTheme }) {
  const read = useRpc(checkReflection), toast = useToast();
  const [open, setOpen] = useState(false), [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ReflectionCheck | null>(null);
  const pending = useRef<symbol | null>(null);
  const foreground = useForeground();
  const close = () => {
    pending.current = null;
    setBusy(false);
    setOpen(false);
    setResult(previous => previous?.status === "current" ? null : previous);
  };
  useEffect(() => {
    if (!foreground) close();
    return () => { pending.current = null; };
  }, [foreground]);

  const check = async (copy: boolean) => {
    if (pending.current || !foreground || (copy && result?.status !== "current")) return;
    const token = pending.current = Symbol();
    setOpen(true);
    setBusy(true);
    try {
      const next = await read({ jobId: job.id, agentId: job.agentId });
      if (token !== pending.current || !isForeground(AppState.currentState)) return;
      if (next.jobId !== job.id || next.agentId !== job.agentId || (next.status === "current"
        && (!next.activeTurnId || next.activeTurnId !== job.source?.state?.activeTurnId
          || next.suggestion !== job.report?.reflection?.suggestedSteer))) throw new Error();
      setResult(next);
      if (!copy || next.status !== "current" || next.suggestion !== result?.suggestion) return;
      try {
        await copyText(next.suggestion);
        toast.show(t("reflect.reviewCopied"), { variant: "success" });
        if (token === pending.current) close();
      } catch { toast.error(t("coreInsights.couldNotCopyTryAgainLater")); }
    } catch {
      if (token === pending.current) setResult(null);
    } finally {
      if (token === pending.current) { pending.current = null; setBusy(false); }
    }
  };

  const meta = { color: theme.colors.foregroundMuted, fontSize: fontSize.meta, lineHeight: 18 };
  const body = { color: theme.colors.foreground, fontSize: fontSize.body, lineHeight: 21 };
  return <View style={{ gap: space.sm }}>
    {!open && result && result.status !== "current" ? <Banner theme={theme} tone="warning" message={description(result)} /> : null}
    <Button theme={theme} icon="ScanLine" testID="reflect-review" label={t("reflect.reviewButton")} onPress={() => void check(false)} />
    <Sheet title={t("reflect.reviewTitle")} open={open} onClose={close}>
      <View style={{ gap: space.xs }}>
        <PaneLabel theme={theme}>{t("reflect.reviewTarget")}</PaneLabel>
        <Text style={[body, { fontWeight: "600" }]}>{result?.agentTitle ?? job.agentTitle}</Text>
        <Text style={meta} selectable>{job.agentId}</Text>
      </View>
      {busy ? <Banner theme={theme} message={t("reflect.reviewChecking")} /> : !result
        ? <Banner theme={theme} tone="warning" message={t("reflect.reviewUnavailable")} />
        : <>
          <Banner theme={theme} tone={result.status === "current" ? "success" : "warning"} message={description(result)} />
          <Text selectable style={meta}>{t("reflect.reviewCheckedAt", { time: result.checkedAt })}{"\n"}
            {t("reflect.activeTurn")} · {result.activeTurnId ?? t("reflect.unknown")}
            {result.evidenceRef ? "\n" + result.evidenceRef : ""}</Text>
          {result.status === "current" ? <>
            <Text testID="reflect-preview" style={[body, { backgroundColor: theme.colors.surface2, padding: space.md, borderRadius: radius.md }]}>{result.suggestion}</Text>
            <Banner theme={theme} tone="warning" message={t("reflect.reviewBoundary")} />
            <Button theme={theme} variant="primary" icon="Copy" testID="reflect-copy" label={t("reflect.reviewCopy")} onPress={() => void check(true)} />
          </> : null}
        </>}
    </Sheet>
  </View>;
}
