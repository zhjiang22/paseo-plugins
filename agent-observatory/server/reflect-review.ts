import { hasReflectionAdvice, type InsightJob, type ReflectionCheck } from "../shared/insights";
import type { SessionTrajectory, TrajectoryRow } from "../shared/trajectory";
import type { PaseoApi } from "./paseo-types";
import { fetchTrajectory } from "./trajectory";

function succeeded(row: TrajectoryRow) {
  const op = row.operation;
  return row.toolStatus === "completed" && !!op && (op.exitCode === 0 || (op.kind === "read" && op.exitCode === undefined));
}

function separateRead(row: TrajectoryRow, failures: TrajectoryRow[]) {
  // Only a completed read of a distinct file can be set aside. A rename, edit or shell command is ambiguous.
  if (row.operation?.kind !== "read" || !succeeded(row) || !failures.length) return false;
  const stem = (path: string) => path.split(/[\\/]/).at(-1)?.split(".")[0]?.toLowerCase();
  const name = stem(row.operation.target);
  return !!name && failures.every(failed => {
    const op = failed.operation;
    return op?.kind === "read" && !!stem(op.target) && stem(op.target) !== name;
  });
}

/** Read through the caller, without an execution client, a model request, or a queue entry. */
export async function reviewReflection(paseo: PaseoApi, job: InsightJob, timeoutMs = 10_000): Promise<ReflectionCheck> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const advice = job.report?.reflection;
    const required = new Set([...(advice?.evidence ?? []), ...(advice?.instructions ?? []).map(item => item.ref)]);
    const fingerprinted = new Set(job.evidence?.filter(row => row.summaryHash).map(row => row.ref));
    const current = await fetchTrajectory(paseo, job.agentId, {
      reflect: { reviewedThrough: job.source?.endSeq ?? 0, capturedAt: job.source?.capturedAt ?? job.createdAt, required, fingerprinted },
      signal: controller.signal,
    });
    return compare(job, current);
  } catch {
    return { jobId: job.id, agentId: job.agentId, agentTitle: job.agentId, checkedAt: new Date().toISOString(),
      activeTurnId: null, endSeq: null, evidenceRef: null, suggestion: null, status: "uncertain", reason: "unavailable" };
  } finally { clearTimeout(timer); }
}

function compare(job: InsightJob, current: SessionTrajectory): ReflectionCheck {
  const { id: jobId, agentId, source } = job;
  const advice = job.report?.reflection;
  const state = current.reflection?.state;
  const snapshot = { jobId, agentId, agentTitle: current.agent.title, checkedAt: current.capturedAt,
    activeTurnId: state?.activeTurnId ?? null, endSeq: current.coverage.endSeq ?? null, evidenceRef: null };
  const uncertain = (reason: Extract<ReflectionCheck, { status: "uncertain" }>["reason"], evidenceRef: string | null = null): ReflectionCheck =>
    ({ ...snapshot, status: "uncertain", reason, suggestion: null, evidenceRef });
  const stale = (reason: Extract<ReflectionCheck, { status: "stale" }>["reason"], evidenceRef: string | null = null): ReflectionCheck =>
    ({ ...snapshot, status: "stale", reason, suggestion: null, evidenceRef });
  const before = source?.state;
  if (!hasReflectionAdvice(job) || !advice || !source || !before || !state?.status) return uncertain("missing");
  if (current.agent.archivedAt || ["idle", "closed", "canceled", "error"].includes(state.status)) return stale("ended");
  if (!before.activeTurnId || !state.activeTurnId || before.status !== "running" || state.status !== "running") return uncertain("missing");
  if (before.activeTurnId !== state.activeTurnId) return stale("turn");
  if (state.pendingPermissions == null || state.waitingOn == null || state.pendingPermissions !== before.pendingPermissions || state.waitingOn !== before.waitingOn) return uncertain("state");
  const { epoch, hasNewer, gap, truncated, endSeq } = current.coverage;
  const goal = advice.instructions?.at(-1), latest = current.reflection?.instructions.at(-1);
  if (!goal?.text || !latest?.text || goal.truncated || latest.truncated || epoch === "legacy" || epoch !== source.epoch
    || hasNewer || gap || truncated || endSeq == null || endSeq < source.endSeq) return uncertain("missing");
  if (goal.ref !== latest.ref || goal.text !== latest.text) return stale("goal", latest.ref);
  const byRef = new Map(current.rows.map(row => [row.ref, row]));
  for (const saved of advice.instructions ?? []) {
    const row = byRef.get(saved.ref);
    const reserved = current.reflection?.instructions.find(item => item.ref === saved.ref);
    if (!row || row.kind !== "user_message" || saved.truncated || reserved?.truncated || row.seqEnd > source.endSeq) return uncertain("missing");
    if ((reserved?.text ?? row.text.trim()) !== saved.text) return stale("goal", row.ref);
  }
  const instruction = byRef.get(goal.ref);
  if (!instruction || instruction.turnId !== state.activeTurnId || instruction.seqEnd > source.endSeq) return uncertain("missing");
  const cited = advice.evidence.map(ref => byRef.get(ref)).filter((row): row is TrajectoryRow =>
    !!row && row.seqEnd <= source.endSeq && !!job.evidence?.some(saved =>
      saved.ref === row.ref && saved.kind === row.kind && saved.toolName === row.toolName
      && (saved.summaryHash ? saved.summaryHash === row.summaryHash : saved.text === row.text)));
  const checks = cited.filter(row => row.kind === "tool_call" && row.turnId === state.activeTurnId && row.seqStart > instruction.seqEnd);
  if (!checks.length) return uncertain("missing");
  const delta = current.rows.filter(row => row.seqEnd > source.endSeq).sort((a, b) => a.seqEnd - b.seqEnd);
  if (delta.some(row => row.turnId !== state.activeTurnId)) return uncertain("activity");
  const failures = checks.filter(row => row.toolStatus === "failed" || (row.operation?.exitCode ?? 0) !== 0);
  for (const failed of failures) {
    const identity = failed.operation?.identity;
    if (!identity) continue;
    const retry = current.rows.findLast(row => row.turnId === state.activeTurnId
      && row.seqStart > failed.seqEnd && row.operation?.identity === identity);
    if (retry && succeeded(retry)) return stale("recovered", retry.ref);
  }
  // A cited live tool can acquire a longer sequence range. It cannot erase proof of recovery,
  // but every original citation must still match before a positive check.
  if (cited.length !== advice.evidence.length) return uncertain("missing");
  // A retry only explains its own row. It cannot clear an intervening change in the diagnosis.
  const changed = delta.find(row => {
    if (advice.verdict === "OFF_TRACK") return true;
    if (separateRead(row, failures)) return false;
    const identity = row.operation?.identity;
    return row.toolStatus !== "failed" || !identity || !failures.some(failed =>
      failed.operation?.identity === identity && failed.summaryHash === row.summaryHash);
  });
  if (changed) return uncertain("activity", changed.ref);
  return { ...snapshot, status: "current", suggestion: advice.suggestedSteer };
}
