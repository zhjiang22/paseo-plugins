import { t } from "./text";
import { reflectionStateSchema } from "./trajectory";
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/** The built-in Grok CLI runner's defaults: a saved `{ kind: "grok" }` (every choice before 2.12) runs with these. */
export const GROK_DEFAULT_MODEL = "grok-4.7";
export const GROK_DEFAULT_EFFORT = "xhigh";
/** `--reasoning-effort` levels the Grok CLI offers, deepest first. */
export const GROK_EFFORTS = ["xhigh", "high", "medium", "low"] as const;
export type GrokEffort = (typeof GROK_EFFORTS)[number];
/** A Grok CLI model id, passed to the CLI as one argument: letters, digits and `._:/-`, never starting with `-` (an option). */
export const grokModelSchema = z.string().min(1).max(80).regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/, { error: () => t("sharedInsights.m001") });
/** "Grok 4.7" for grok-<version> ids; any other id as written. */
export function grokModelLabel(model: string): string { return /^grok-\d+(?:\.\d+)*$/.test(model) ? `Grok ${model.slice(5)}` : model; }
/** "Grok 4.7 · xhigh" for the defaults. */
export function grokRunnerLabel(runner: { model?: string; effort?: string }): string { return `${grokModelLabel(runner.model ?? GROK_DEFAULT_MODEL)} · ${runner.effort ?? GROK_DEFAULT_EFFORT}`; }

/**
 * Who writes reports and suggestions. `auto` (the default) picks at run time: the Grok CLI when it is installed,
 * otherwise an enabled Paseo provider (Claude Code, then Codex, then providers that extend them) with its default model.
 * `grok` is the Grok CLI (tools disabled, empty temp directory) with an optional model and reasoning effort (grok-4.7 ·
 * xhigh when unset). `profile` / `provider` start a Paseo agent with that profile or provider/model as a sub-agent of
 * the analysed Agent (its workspace, a verified read-only or ask-first mode, approval requests denied), archived when done.
 */
export const insightRunnerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("auto") }),
  z.object({ kind: z.literal("grok"), model: grokModelSchema.optional(), effort: z.enum(GROK_EFFORTS).optional() }),
  z.object({ kind: z.literal("profile"), profileId: z.string().min(1).max(200) }),
  z.object({ kind: z.literal("provider"), provider: z.string().min(1).max(120), model: z.string().min(1).max(240).nullable(), thinkingOptionId: z.string().min(1).max(120).nullable() }),
]);
/** What actually ran a job, resolved when it started (a profile can change later). */
export const insightRunnerInfoSchema = z.object({
  /** `auto` only while a queued job waits for its runner to be picked. */
  kind: z.enum(["auto", "grok", "profile", "provider"]),
  /** "Grok 4.7 · xhigh", the profile name, or "Claude Code · claude · Opus 5.5 · max". */
  label: z.string().max(160),
  provider: z.string().max(120).nullable(),
  model: z.string().max(240).nullable(),
  thinkingOptionId: z.string().max(120).nullable(),
  modeId: z.string().max(80).nullable(),
  /** The Paseo analysis agent (archived when done), openable from the report; null for the built-in Grok CLI. */
  sessionAgentId: z.string().max(256).nullable(),
});
export const insightSettingsSchema = z.object({
  /** Off by default; 2.7 switched every earlier saved setting off once. */
  autoEnabled: z.boolean(),
  minTurns: z.number().int().min(2).max(20),
  minTools: z.number().int().min(1).max(100),
  cooldownHours: z.number().min(1).max(168),
  runner: insightRunnerSchema.default({ kind: "auto" }),
});
const findingSchema = z.object({
  id: z.string().max(80),
  severity: z.enum(["high", "medium", "low"]),
  category: z.enum(["failure", "loop", "efficiency", "coordination", "quality"]),
  title: z.string().max(180),
  detail: z.string().max(4000),
  evidence: z.array(z.string().max(300)).max(12),
  recommendation: z.string().max(2500),
});
/** What a reviewer's reply must hold. This alone decides whether a reply is valid; the claims below never do. */
export const insightReportSchema = z.object({
  summary: z.string().min(1).max(4000),
  health: z.enum(["healthy", "watch", "blocked"]),
  confidence: z.enum(["high", "medium", "low"]),
  findings: z.array(findingSchema).max(12),
  strengths: z.array(z.string().max(1500)).max(8),
  nextActions: z.array(z.string().max(1500)).max(8),
  limitations: z.array(z.string().max(1500)).max(8),
});
/** A manual diagnosis uses the summary as the inference and limitations for unverified assumptions. */
const reflectionSchema = z.object({
  verdict: z.enum(["HEALTHY", "UNCERTAIN", "STUCK", "OFF_TRACK", "BLOCKED"]),
  objective: z.string().min(1).max(1500), facts: z.string().min(1).max(2000), evidence: findingSchema.shape.evidence,
  nextAction: z.enum(["continue", "observe", "suggest", "human"]), suggestedSteer: z.string().max(1200),
});
export const reflectionReplySchema = insightReportSchema.pick({ summary: true, confidence: true, limitations: true }).extend({ reflection: reflectionSchema });
export const WEB_CLAIMS = { count: 8, text: 600, quote: 600 };
const claimBasis = z.enum(["quote", "inferred", "unverified"]);
/**
 * The reply asked for when the evidence has web rows (#73): a finding also lists its web-based claims. Plain strings, "" for
 * none, because a provider that enforces a schema takes every field as required. serverInsightAnalysis.m025 says the same in words.
 */
export const insightClaimsReportSchema = insightReportSchema.extend({ findings: z.array(findingSchema.extend({
  claims: z.array(z.object({ text: z.string().max(WEB_CLAIMS.text), basis: claimBasis, ref: z.string().max(300), url: z.string().max(300), quote: z.string().max(WEB_CLAIMS.quote) })).max(WEB_CLAIMS.count),
})).max(12) });
/** A finding's web-based claims as the server checked them, and the pages they name, each page once (#73, server/web-evidence.ts). */
export const findingWebSchema = z.object({
  claims: z.array(z.object({
    text: z.string().max(WEB_CLAIMS.text),
    /** `quote`: the passage is in the recorded text of the page that `ref` fetched. That is all it says; it does not prove the claim. */
    basis: claimBasis,
    quote: z.string().max(WEB_CLAIMS.quote).nullable(),
    ref: z.string().max(300).nullable(),
    /** Index in `pages`. */
    page: z.number().int().nonnegative().nullable(),
  })).max(WEB_CLAIMS.count),
  pages: z.array(z.object({
    title: z.string().max(200), url: z.string().max(400),
    /** Only an http(s) URL that is shown whole, neither masked nor cut, can be opened. */
    link: z.boolean(),
    /** The finding's rows that have this page: a search with its query, or a fetch (null). */
    rows: z.array(z.object({ ref: z.string().max(300), query: z.string().max(300).nullable() })).max(20),
  })).max(WEB_CLAIMS.count),
});
/** A stored report. Claims that do not read here (another version's) are left out; the report is not. */
const storedReportSchema = insightReportSchema.extend({ reflection: reflectionSchema.extend({
  question: z.string().max(2000).optional(), instructions: z.array(z.object({
    ref: z.string(), text: z.string().max(3000), truncated: z.boolean(),
    /** Of the whole masked instruction, taken before any cut. */
    summaryHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  })).max(3).optional(),
}).optional(), findings: z.array(findingSchema.extend({ web: findingWebSchema.optional().catch(undefined) })).max(12) });
/** Collected source excerpts matched to exact report references, not model-created quotations. */
export const insightEvidenceSchema = z.object({
  ref: z.string().min(1).max(300),
  at: z.string().nullable(),
  kind: z.string().max(100),
  toolName: z.string().max(200).nullable(),
  text: z.string().max(2000),
  summaryHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  /** Reflect only: a call that still ran, or a message that may still have been written, when it was cited. */
  unfinished: z.literal(true).optional(),
});
export const insightSourceSchema = z.object({
  epoch: z.string(), endSeq: z.number().int().nonnegative(), capturedAt: z.string(),
  userTurns: z.number().int().nonnegative(), lastTurnId: z.string().nullable(),
  observedTurnCounter: z.number().int().nonnegative(),
  observedGeneration: z.number().int().nonnegative().optional(),
  /** The turn counter both were read from. They cannot be compared with another one, which began after that one was lost (#100). */
  observedCounterId: z.string().optional(),
  state: reflectionStateSchema.optional(),
});
export const findingFeedbackSchema = z.object({ status: z.enum(["open", "resolved", "false_positive"]), updatedAt: z.string() });
const reflectSourceSchema = z.object({ provider: z.string(), model: z.string().nullable() });
export const reflectReviewerSchema = z.object({
  provider: z.string().max(120).regex(/^[\w.-]+$/), model: z.string().min(1).max(240).regex(/^[\w./:-]+$/),
  account: z.string().max(48).regex(/^[\p{L}\p{N}_.-]+$/u), workspaceId: z.string().min(1).max(256),
  thinkingOptionId: z.string().min(1).max(120).nullable(),
});
const reflectChoiceSchema = reflectReviewerSchema.extend({ source: reflectSourceSchema, confirmed: z.literal(true) });
export type ReflectReviewer = z.infer<typeof reflectReviewerSchema>;
export type ReflectChoice = z.infer<typeof reflectChoiceSchema>;
/** Why reflect-reviewers.json offers nobody: there is none, the file as a whole is refused, or no entry can be used now. */
export const REFLECT_PROBLEMS = ["missing", "unreadable", "permissions", "size", "json", "entries", "duplicate", "accounts", "ineligible", "workspace"] as const;
export type ReflectProblem = (typeof REFLECT_PROBLEMS)[number];
export const listReflectReviewers = defineRpc({
  name: "observatory.insights.reviewers", input: z.object({ agentId: z.string().min(1).max(256) }),
  /** `problem`: set when there are no choices. */
  output: z.object({ source: reflectSourceSchema, choices: z.array(reflectReviewerSchema).max(16), problem: z.enum(REFLECT_PROBLEMS).nullable() }),
});
export function sameReflectReviewer(left: ReflectReviewer, right: ReflectReviewer): boolean {
  return left.provider === right.provider && left.model === right.model && left.account === right.account
    && left.workspaceId === right.workspaceId && left.thinkingOptionId === right.thinkingOptionId;
}
export function defaultReflectReviewer(source: ReflectChoice["source"], choices: ReflectReviewer[]) {
  return choices.find(item => item.provider === source.provider && item.model === source.model) ?? null;
}
/**
 * When a report (#66) or a suggestion set (#101) was written: `completedAt`, which feedback never moves; for one finished
 * before that was recorded, `updatedAt` as long as it has no feedback. Null when feedback has moved it: nothing saved says.
 */
export function writtenAt(job: { completedAt?: string; updatedAt: string }, feedback: Readonly<Record<string, unknown>> | undefined): string | null {
  return job.completedAt || (Object.keys(feedback ?? {}).length ? null : job.updatedAt);
}
export const insightJobSchema = z.object({
  reviewer: reflectReviewerSchema.optional(),
  id: z.string(), agentId: z.string(), agentTitle: z.string(), projectName: z.string(),
  /** `updatedAt` also moves when a finding's feedback is written; `completedAt` is when the report was written (#66). */
  createdAt: z.string(), updatedAt: z.string(), completedAt: z.string().optional(),
  status: z.enum(["queued", "collecting", "analyzing", "completed", "failed", "canceled", "skipped"]),
  trigger: z.enum(["manual", "auto"]), stage: z.string(),
  eligibility: z.object({ eligible: z.boolean(), turnCount: z.number(), toolCount: z.number(), reason: z.string() }).nullable(),
  coverage: z.object({ rows: z.number(), truncated: z.boolean(), oldestAt: z.string().nullable(), newestAt: z.string().nullable(), characters: z.number() }).nullable(),
  report: storedReportSchema.nullable(),
  evidence: z.array(insightEvidenceSchema).max(80).optional(),
  /** Model id ("grok-4.7", "claude-opus-5-5[1m]" …) and thinking option; reports before 2.7 are always Grok 4.6/4.7 · xhigh. */
  model: z.string().min(1).max(240), effort: z.string().max(120).nullable(),
  runner: insightRunnerInfoSchema.optional(),
  usage: z.object({ inputTokens: z.number().nullable(), outputTokens: z.number().nullable(), costUsd: z.number().nullable() }).nullable(),
  error: z.string().nullable(),
  source: insightSourceSchema.optional(),
  freshness: z.object({ state: z.enum(["current", "new_activity", "unknown"]), newTurns: z.number().int().nonnegative().nullable(), latestTurnAt: z.string().nullable() }).optional(),
  reviewContext: z.object({ mode: z.enum(["full", "incremental"]), baseJobId: z.string().nullable(), newRows: z.number().int().nonnegative(), unresolvedFindings: z.number().int().nonnegative() }).optional(),
  findingFeedback: z.record(z.string(), findingFeedbackSchema).optional(),
  nextAutoAt: z.string().nullable().optional(),
  skipCount: z.number().int().positive().optional(),
});
export const insightJobSummarySchema = insightJobSchema.omit({ report: true, evidence: true }).extend({
  reportAvailable: z.boolean(), summary: z.string().nullable(), health: z.enum(["healthy", "watch", "blocked"]).nullable(),
  findings: z.number().int().nonnegative(), resolvedFindings: z.number().int().nonnegative(),
});
export const listInsightJobs = defineRpc({
  name: "observatory.insights.list", input: z.object({ agentId: z.string().min(1).max(256).optional(), revision: z.number().int().nonnegative().optional() }),
  /** `runnerLabel`: the configured runner's display label (2.7). `reflectReady`: the host's reviewer file has an approved entry. */
  output: z.object({ settings: insightSettingsSchema, runnerLabel: z.string().max(160).optional(), reflectReady: z.boolean().optional(), jobs: z.array(insightJobSummarySchema).max(140),
    persistenceError: z.string().nullable(), available: z.boolean(), revision: z.number().int().nonnegative(), unchanged: z.boolean(), activeCount: z.number().int().nonnegative(), nextScheduledAt: z.string().nullable().optional() }),
});
export const getInsightReport = defineRpc({ name: "observatory.insights.report", input: z.object({ jobId: z.string().min(1).max(128) }),
  output: z.object({ job: insightJobSchema.nullable(), revision: z.number().int().nonnegative() }) });
export const setFindingFeedback = defineRpc({ name: "observatory.insights.feedback",
  input: z.object({ jobId: z.string().min(1).max(128), findingId: z.string().max(80), status: findingFeedbackSchema.shape.status }),
  output: insightJobSchema });
export const getInsightState = defineRpc({
  name: "observatory.insights.state",
  input: z.object({ agentId: z.string().min(1).max(256).optional() }),
  output: z.object({ settings: insightSettingsSchema, jobs: z.array(insightJobSchema), persistenceError: z.string().nullable(), available: z.boolean() }),
});
export const startInsight = defineRpc({
  name: "observatory.insights.start",
  /** `runner` overrides the configured runner for this one analysis. */
  input: z.object({ agentId: z.string().min(1).max(256), question: z.string().max(2000).optional(), mode: z.enum(["full", "incremental", "reflect"]).optional(),
    runner: insightRunnerSchema.optional(), reviewer: reflectChoiceSchema.optional() })
    .refine(input => input.mode === "reflect" ? !!input.reviewer && !input.runner : !input.reviewer),
  output: insightJobSchema,
});
/** An observation at the time of this read, never a delivery capability or a persisted approval. */
const reflectionCheckSchema = z.object({
  jobId: z.string(), agentId: z.string(), agentTitle: z.string(), checkedAt: z.string(),
  activeTurnId: z.string().nullable(), endSeq: z.number().nullable(), evidenceRef: z.string().nullable(),
});
export const checkReflection = defineRpc({
  name: "observatory.insights.recheck",
  input: z.object({ jobId: z.string().min(1).max(256), agentId: z.string().min(1).max(256) }).strict(),
  output: z.discriminatedUnion("status", [
    reflectionCheckSchema.extend({ status: z.literal("current"), suggestion: z.string().min(1).max(1200) }),
    /** The premise still stands, but the session did something since. `evidenceRef`: the first new step that could matter, if any. */
    reflectionCheckSchema.extend({ status: z.literal("moved"), newSteps: z.number().int().nonnegative(), waitChanged: z.boolean(), suggestion: z.string().min(1).max(1200) }),
    reflectionCheckSchema.extend({ status: z.literal("stale"), reason: z.enum(["ended", "turn", "goal", "recovered"]), suggestion: z.null() }),
    reflectionCheckSchema.extend({ status: z.literal("uncertain"), reason: z.enum(["unavailable", "missing", "succeeded"]), suggestion: z.null() }),
  ]),
});
export type ReflectionCheck = z.infer<typeof checkReflection.output>;
export const cancelInsight = defineRpc({
  name: "observatory.insights.cancel", input: z.object({ jobId: z.string().min(1).max(128) }), output: insightJobSchema,
});
/** Partial update; turning auto off also cancels queued automatic jobs. */
export const updateInsightSettings = defineRpc({
  name: "observatory.insights.configure", input: z.object({ autoEnabled: z.boolean().optional(), runner: insightRunnerSchema.optional() }), output: insightSettingsSchema,
});
/**
 * How a runner will analyse: `none` = tools disabled (built-in Grok CLI); `read` = a read-only mode (plan / ask / Codex's
 * read-only sandbox); `ask` = an ask-first mode without a read-only one (Claude Code's Always Ask): tool requests that
 * need approval are denied automatically, actions the provider allows without approval (reading files) may still run.
 */
export const RUNNER_ACCESS = ["none", "read", "ask"] as const;
export const insightRunnerOptionSchema = z.object({
  runner: insightRunnerSchema,
  label: z.string().max(160),
  /** Profile notes or provider description, trimmed. */
  detail: z.string().max(400).nullable(),
  providerLabel: z.string().max(160).nullable(),
  modelLabel: z.string().max(240).nullable(),
  thinkingLabel: z.string().max(120).nullable(),
  available: z.boolean(),
  /** Why it cannot run, or a caution for `ask` access. */
  reason: z.string().max(300).nullable(),
  access: z.enum(RUNNER_ACCESS),
  /** The mode an analysis will use (not the profile's own mode). */
  modeId: z.string().max(80).nullable(),
});
export const insightProviderOptionSchema = z.object({
  provider: z.string().max(120), label: z.string().max(160), available: z.boolean(), reason: z.string().max(300).nullable(),
  access: z.enum(RUNNER_ACCESS), modeId: z.string().max(80).nullable(), defaultModel: z.string().max(240).nullable(),
});
/** Automatic choice, the Grok CLI, the host's agent profiles (daemon config) and enabled providers, from cached daemon snapshots (no provider probes). */
export const listInsightRunners = defineRpc({
  name: "observatory.insights.runners", input: z.object({}),
  output: z.object({ auto: insightRunnerOptionSchema, builtin: insightRunnerOptionSchema, profiles: z.array(insightRunnerOptionSchema).max(40), providers: z.array(insightProviderOptionSchema).max(40) }),
});
export const insightModelOptionSchema = z.object({
  id: z.string().max(240), label: z.string().max(240), isDefault: z.boolean(),
  thinking: z.array(z.object({ id: z.string().max(120), label: z.string().max(120) })).max(16), defaultThinkingOptionId: z.string().max(120).nullable(),
});
export const listInsightModels = defineRpc({
  name: "observatory.insights.models", input: z.object({ provider: z.string().min(1).max(120) }),
  output: z.object({ provider: z.string().max(120), models: z.array(insightModelOptionSchema).max(150) }),
});
export type InsightSettings = z.infer<typeof insightSettingsSchema>;
export type InsightRunner = z.infer<typeof insightRunnerSchema>;
export type InsightRunnerInfo = z.infer<typeof insightRunnerInfoSchema>;
export type InsightRunnerOption = z.infer<typeof insightRunnerOptionSchema>;
export type InsightProviderOption = z.infer<typeof insightProviderOptionSchema>;
export type InsightModelOption = z.infer<typeof insightModelOptionSchema>;
export type InsightRunners = z.infer<typeof listInsightRunners.output>;
export type InsightJob = z.infer<typeof insightJobSchema>;
export function hasReflectionAdvice(job: InsightJob): boolean {
  const advice = job.report?.reflection;
  return job.status === "completed" && job.trigger === "manual" && !!job.reviewer && !!advice?.suggestedSteer.trim()
    && ["STUCK", "OFF_TRACK", "BLOCKED"].includes(advice.verdict) && ["suggest", "human"].includes(advice.nextAction);
}
export type InsightReport = z.infer<typeof storedReportSchema>;
export type FindingWeb = z.infer<typeof findingWebSchema>;
export type InsightEvidence = z.infer<typeof insightEvidenceSchema>;
export type InsightState = z.infer<typeof getInsightState.output>;
export type InsightSource = z.infer<typeof insightSourceSchema>;
export type FindingFeedback = z.infer<typeof findingFeedbackSchema>;
export type InsightJobSummary = z.infer<typeof insightJobSummarySchema>;
export type InsightListState = z.infer<typeof listInsightJobs.output>;
export type EvidenceTarget = { agentId: string; ref: string };
