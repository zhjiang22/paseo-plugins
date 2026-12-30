import { hasReflectionAdvice, type InsightJob, type ReflectionCheck } from "../shared/insights";
import type { SessionTrajectory, TrajectoryRow } from "../shared/trajectory";
import type { PaseoApi } from "./paseo-types";
import { fetchTrajectory, referenceStart } from "./trajectory";

const failed = (row: TrajectoryRow) => row.toolStatus === "failed" || !!row.operation?.exitCode;

function separateRead(row: TrajectoryRow, failures: TrajectoryRow[]) {
  // Only a completed read of a distinct file can be set aside. A rename, edit or shell command is ambiguous.
  if (row.operation?.kind !== "read" || row.toolStatus !== "completed" || row.operation.exitCode || !failures.length) return false;
  const stem = (path: string) => path.split(/[\\/]/).at(-1)?.split(".")[0]?.toLowerCase();
  const name = stem(row.operation.target);
  return !!name && failures.every(failure => {
    const op = failure.operation;
    return op?.kind === "read" && !!stem(op.target) && stem(op.target) !== name;
  });
}

/**
 * The retry that shows the call in `failure` working now, by how its latest finished retry ended: one that failed again takes an earlier
 * success back, one that still runs or was canceled tells nothing. A call in a folder known to be another one is another check.
 * `sure` is false when the provider does not say where one of the two ran (Claude Code and ACP agents) or how the retry ended.
 */
function recovery(failure: TrajectoryRow, rows: readonly TrajectoryRow[]): { ref: string; sure: boolean } | null {
  const before = failure.operation;
  if (!before) return null;
  const known = (row: TrajectoryRow) => before.folder !== null && row.operation!.folder !== null;
  const retry = rows.filter(row => row.operation?.call === before.call && row.seqStart > failure.seqEnd && ["completed", "failed"].includes(row.toolStatus ?? "")
    && (!known(row) || row.operation.folder === before.folder)).sort((a, b) => a.seqEnd - b.seqEnd).at(-1);
  if (!retry || failed(retry)) return null;
  const { exitCode, kind } = retry.operation!;
  // Claude Code records no exit codes: its "failed" and "completed" tell. A code that is missing only now tells nothing.
  return { ref: retry.ref, sure: known(retry) && (exitCode === 0 || kind !== "shell" || before.exitCode === undefined) };
}

/** Read through the caller, without an execution client, a model request, or a queue entry. */
export async function reviewReflection(paseo: PaseoApi, job: InsightJob, timeoutMs = 10_000): Promise<ReflectionCheck> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const advice = job.report?.reflection, instructions = advice?.instructions ?? [];
    const required = new Set([...(advice?.evidence ?? []), ...instructions.map(item => item.ref)]);
    const fingerprinted = new Set([...(job.evidence ?? []), ...instructions].filter(row => row.summaryHash).map(row => row.ref));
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

/**
 * The advice is withheld once its premise is gone or cannot be checked: the turn ended or changed, the goal changed, a cited failure
 * works now, or the cited evidence is not what it was. Anything else the session did since only makes it `moved`: a running session
 * always moves on while it is being reviewed, so the reader gets the advice with a warning and decides.
 */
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
  if (state.pendingPermissions == null || state.waitingOn == null) return uncertain("missing");
  const { epoch, hasNewer, gap, truncated, endSeq } = current.coverage;
  const goal = advice.instructions?.at(-1), latest = current.reflection?.instructions.at(-1);
  if (!goal?.text || !latest?.text || epoch === "legacy" || epoch !== source.epoch
    || hasNewer || gap || truncated || endSeq == null || endSeq < source.endSeq) return uncertain("missing");
  if (goal.ref !== latest.ref) return stale("goal", latest.ref);
  const rows = new Map(current.rows.map(row => [referenceStart(row.ref), row]));
  for (const saved of advice.instructions ?? []) {
    const row = rows.get(referenceStart(saved.ref));
    if (!row || row.ref !== saved.ref || row.kind !== "user_message" || !saved.summaryHash) return uncertain("missing");
    if (row.summaryHash !== saved.summaryHash) return stale("goal", row.ref);
  }
  const instruction = rows.get(referenceStart(goal.ref))!;
  const cited = advice.evidence.flatMap(ref => {
    const saved = job.evidence?.find(item => item.ref === ref), row = rows.get(referenceStart(ref));
    if (!saved || !row || saved.kind !== row.kind || saved.toolName !== row.toolName) return [];
    // A call cited while it ran is still that call once it has said more or ended, and so is a message. What came since is new activity.
    if (row.ref !== ref) return saved.unfinished ? [row] : [];
    return (saved.summaryHash ? saved.summaryHash === row.summaryHash : saved.text === row.text) ? [row] : [];
  });
  const checks = cited.filter(row => row.kind === "tool_call" && row.seqStart > instruction.seqEnd);
  if (!checks.length) return uncertain("missing");
  const failures = checks.filter(failed), recovered = failures.flatMap(failure => recovery(failure, current.rows) ?? []);
  const proven = recovered.find(retry => retry.sure);
  if (proven) return stale("recovered", proven.ref);
  if (recovered.length) return uncertain("succeeded", recovered[0].ref);
  // Finding a recovery takes one cited failure, but showing the advice takes every original citation.
  if (cited.length !== advice.evidence.length) return uncertain("missing");
  const delta = current.rows.filter(row => row.seqEnd > source.endSeq).sort((a, b) => a.seqEnd - b.seqEnd);
  // A retry only explains its own row. It cannot clear an intervening change in the diagnosis.
  const changed = delta.find(row => {
    if (advice.verdict === "OFF_TRACK") return true;
    if (separateRead(row, failures)) return false;
    return row.toolStatus !== "failed" || !row.operation || row.operation.folder === null || !failures.some(failure => failure !== row
      && failure.operation?.call === row.operation!.call && failure.summaryHash === row.summaryHash);
  });
  const waitChanged = state.pendingPermissions !== before.pendingPermissions || state.waitingOn !== before.waitingOn;
  if (!changed && !waitChanged) return { ...snapshot, status: "current", suggestion: advice.suggestedSteer };
  return { ...snapshot, status: "moved", newSteps: delta.length, waitChanged, evidenceRef: changed?.ref ?? null, suggestion: advice.suggestedSteer };
}
