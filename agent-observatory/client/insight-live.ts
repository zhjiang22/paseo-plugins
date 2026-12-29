import { createContext, useContext } from "react";
import { prepareInsightSuggestions, type OverviewDays, type SuggestionJob } from "../shared/insight-overview";
import type { InsightRunner } from "../shared/insights";

/** Input of the one-shot manual suggestion subscription (Paseo 0.23 `client.subscribe`). */
export interface LiveSuggestionInput { requestId: string; days: OverviewDays; runner?: InsightRunner; utcOffsetMinutes?: number; timeZone?: string }
export interface LiveSuggestionClosed { error?: Error }
/** A subscription handle as the host returns it; calling it or `release()` ends the subscription. */
export interface LiveSuggestionHandle { (): void; release?(): Promise<void> | void; ready?: Promise<void> }
/**
 * Starts one manual suggestion request on this surface's host client and keeps its caller-scoped context alive while it
 * runs. Null on hosts older than 0.23, where `client.subscribe` is absent and the plain RPC is used instead.
 */
export type LiveSuggestionSubscribe = (input: LiveSuggestionInput, onEvent: (job: SuggestionJob) => void, options?: { onClosed?: (closed: LiveSuggestionClosed) => void; signal?: AbortSignal }) => LiveSuggestionHandle;
/** Provided by the UI chunk from its own host client: a client is never shared across hosts. */
export const LiveSuggestContext = createContext<LiveSuggestionSubscribe | null>(null);
export function useLiveSuggest(): LiveSuggestionSubscribe | null { return useContext(LiveSuggestContext); }

export interface StartLiveSuggestionOptions {
  input: LiveSuggestionInput;
  subscribe: LiveSuggestionSubscribe;
  onUpdate: (job: SuggestionJob) => void;
  onDone: (job: SuggestionJob) => void;
  onError: (error: Error) => void;
}
/**
 * Starts the one-shot subscription for a manual button press. It releases as soon as the job reaches a terminal state,
 * fails, or is closed by the host, and the caller-supplied requestId is the reconnect idempotency key (never reused).
 */
export function startLiveSuggestion({ input, subscribe, onUpdate, onDone, onError }: StartLiveSuggestionOptions): { requestId: string; release(): void } {
  let handle: LiveSuggestionHandle | undefined, finished = false;
  const release = () => {
    if (!handle) return;
    const current = handle; handle = undefined;
    try { if (typeof current === "function") current(); } catch { /* already closed */ }
  };
  const fail = (error: Error) => {
    if (finished) return;
    finished = true; release(); onError(error);
  };
  handle = subscribe(input, job => {
    if (finished) return;
    onUpdate(job);
    if (job.status === "queued" || job.status === "collecting" || job.status === "analyzing") return;
    finished = true; release(); onDone(job);
  }, { onClosed: closed => fail(closed.error ?? new Error("suggestion subscription closed")) });
  // A host may deliver an initial/terminal event before subscribe() returns its handle.
  const ready = handle?.ready;
  if (finished) release();
  void ready?.catch(error => fail(error instanceof Error ? error : new Error(String(error))));
  return { requestId: input.requestId, release: () => { finished = true; release(); } };
}

/**
 * Only a host that predates the prepare RPC answers with an unknown/absent method. Permission denials, timeouts and
 * transport failures are real errors and must not silently start a second run through the old RPC.
 */
export function isLegacyPrepareError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "access_denied" || /not authorized|permission|timeout|timed out|closed/i.test(message)) return false;
  // Only an explicit "this host lacks the prepare method" response qualifies. Broad "not supported" or a missing
  // unrelated RPC method could mask a real failure and silently start a second run through the old RPC.
  if (!message.includes(prepareInsightSuggestions.name)) return false;
  return /does not contribute RPC|Unknown RPC method|method not found/i.test(message);
}

/**
 * Runs a manual suggestion through prepare + subscription when the host supports it. Only a host that predates the
 * prepare RPC falls back to the old RPC; permission denials, timeouts and transport errors are surfaced, never retried.
 */
export async function startPreparedOrLegacySuggestion<T>(
  prepare: () => Promise<{ requestId: string; live: boolean }>,
  startLegacy: () => Promise<T>,
  startLive: (requestId: string) => Promise<T>,
): Promise<T> {
  let prepared: { requestId: string; live: boolean };
  try { prepared = await prepare(); }
  catch (error) { if (!isLegacyPrepareError(error)) throw error; return startLegacy(); }
  if (!prepared.live) return startLegacy();
  return startLive(prepared.requestId);
}
