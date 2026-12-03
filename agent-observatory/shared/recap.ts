import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { insightRunnerSchema } from "./insights";
import { quickReplyText, type QuickReply } from "./reply";
import { foldFind } from "./timeline-find";

/**
 * 每轮小结 (turn summary) and 建议回复 (a suggested reply): after a top-level Agent's turn ends normally and it rests for about
 * ten seconds, a model writes one line about the goal and the progress, the next step, and optionally the message the user
 * is most likely to send next (server/recap.ts). Off on a new install; the switches and the model are host settings.
 */

/** How long a recap may be: what the model is asked for (characters for Chinese, Japanese and Korean, words otherwise), and what is kept. */
export const RECAP_LIMITS = { summaryCharacters: 25, nextCharacters: 12, summaryWords: 20, nextWords: 8, summaryStored: 300, nextStored: 120, replyStored: 60 } as const;
/** A recap's own default effort for the built-in Grok CLI: quick rather than deep (an analysis defaults to xhigh). */
export const RECAP_GROK_EFFORT = "low";

/**
 * A direct OpenAI-compatible endpoint for recaps (`POST {baseUrl}/chat/completions`, no tools): no Grok CLI and no helper
 * sub-agent, so no 30-minute helper cooldown. The API key is not part of this setting: it lives in the host's plugin data
 * (`recap-openai-key.json`, 0600) and is only ever read back as a masked preview.
 */
export const openAiRecapRunnerSchema = z.object({
  kind: z.literal("openai"),
  /** Base URL only (a path such as `/v1` is fine); `/chat/completions` is appended. */
  baseUrl: z.string().min(1).max(500),
  model: z.string().min(1).max(240),
  /** Sent as `reasoning_effort` only when set; endpoints that do not know it may reject it. */
  reasoningEffort: z.string().min(1).max(40).optional(),
  maxTokens: z.number().int().min(64).max(8192).optional(),
  timeoutSeconds: z.number().int().min(5).max(120).optional(),
});
/** Who writes a recap: the analysis runners plus the direct OpenAI-compatible endpoint (recap only). */
export const recapRunnerSchema = z.union([insightRunnerSchema, openAiRecapRunnerSchema]);
export type RecapRunner = z.infer<typeof recapRunnerSchema>;
export type OpenAiRecapRunner = z.infer<typeof openAiRecapRunnerSchema>;

/**
 * `localhost`, `127.0.0.0/8` and `::1`: the only hosts a direct endpoint may call over plain HTTP. A name under `.localhost`
 * is not one of them: nothing guarantees it resolves to this machine, so it needs HTTPS like any other host.
 */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1");
  if (host === "localhost" || host === "::1") return true;
  const octets = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return !!octets && octets.slice(1).every(octet => Number(octet) <= 255);
}

/**
 * The host setting `recap` (`$PASEO_HOME/plugin-settings/agent-observatory/recap.json`). `enabled`: write recaps (sends
 * conversation text to the chosen model); `suggestions`: also ask for the next message, shown as an AI-suggested reply;
 * `runner`: who writes them, the built-in Grok CLI (low effort unless set), a profile or provider (a temporary sub-agent
 * per recap), or a direct OpenAI-compatible endpoint (no sub-agent). `auto` is not offered here and runs as the Grok CLI.
 */
export const recapSettings = defineSettings({
  id: "recap",
  scope: "host",
  version: 1,
  schema: z.object({
    enabled: z.boolean().default(false),
    suggestions: z.boolean().default(false),
    runner: recapRunnerSchema.default({ kind: "grok" }),
  }),
});
export type RecapSettings = z.output<typeof recapSettings.schema>;
export const RECAP_DEFAULTS: RecapSettings = { enabled: false, suggestions: false, runner: { kind: "grok" } };

const id = z.string().min(1).max(256), revision = z.string().min(1).max(80), instant = z.iso.datetime().nullable();
/**
 * One Agent's recap as the list sends it. `summary` is null while its first one is being written. `roundAt` / `endedAt`:
 * when the plugin saw the turn it describes start and end, so a client tells whether it is about the turn it shows. `stale`:
 * a turn started since. `state`: `pending` (the quiet wait or the queue) and `generating` (the model is writing); a failure
 * leaves it `idle` and says nothing. `reply` only while the recap is current and suggestions are on.
 */
export const recapViewSchema = z.object({
  agentId: id,
  summary: z.string().max(RECAP_LIMITS.summaryStored * 2).nullable(),
  next: z.string().max(RECAP_LIMITS.nextStored * 2).nullable(),
  reply: z.string().max(RECAP_LIMITS.replyStored * 2).nullable(),
  at: instant,
  roundAt: instant,
  endedAt: instant,
  stale: z.boolean(),
  state: z.enum(["idle", "pending", "generating"]),
  /** Who wrote it ("Grok 4.7 · low", a profile's name …). */
  runner: z.string().max(160).nullable(),
});
export type RecapView = z.infer<typeof recapViewSchema>;
export const getRecaps = defineRpc({
  name: "observatory.recap.list",
  input: z.object({ revision: revision.optional() }),
  output: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("full"), revision, enabled: z.boolean(), suggestions: z.boolean(), recaps: z.array(recapViewSchema).max(400) }),
    z.object({ mode: z.literal("unchanged"), revision }),
  ]),
});
export type RecapAnswer = z.infer<typeof getRecaps.output>;
export type RecapList = Extract<RecapAnswer, { mode: "full" }>;

/**
 * For the settings: who writes recaps and whether it can now. `problem`: `grok` (no Grok CLI found), `runner` (the chosen
 * profile, provider or endpoint cannot run; `reason` says why), `backoff` (recent runs failed: recaps pause until `until`;
 * with the direct endpoint `reason` says why the last one failed, such as `HTTP 401: …` or a timeout, never with the key).
 */
export const getRecapStatus = defineRpc({
  name: "observatory.recap.status",
  input: z.object({}),
  output: z.object({
    enabled: z.boolean(), suggestions: z.boolean(), runner: z.string().max(160), available: z.boolean(),
    problem: z.enum(["grok", "runner", "backoff"]).nullable(), reason: z.string().max(300).nullable(), until: instant,
    active: z.number().int().nonnegative(), queued: z.number().int().nonnegative(),
    lastAt: instant, lastOutcome: z.enum(["written", "failed", "skipped"]).nullable(),
  }),
});
export type RecapStatus = z.infer<typeof getRecapStatus.output>;

/**
 * The OpenAI-compatible endpoint's API key, write-only: `set` stores it in the host's plugin data (0600, never in the
 * settings the clients read), and every read only shows a masked preview. A key is bound to the base URL it was saved for.
 */
const recapKeyState = z.object({ hasKey: z.boolean(), preview: z.string().max(40), matchesBaseUrl: z.boolean() });
export type RecapKeyState = z.infer<typeof recapKeyState>;
export const getRecapKey = defineRpc({
  name: "observatory.recap.key.status",
  input: z.object({ baseUrl: z.string().max(500).optional() }),
  output: recapKeyState,
});
export const setRecapKey = defineRpc({
  name: "observatory.recap.key.set",
  input: z.object({ baseUrl: z.string().min(1).max(500), apiKey: z.string().min(1).max(4000) }),
  output: recapKeyState,
});
export const clearRecapKey = defineRpc({
  name: "observatory.recap.key.clear",
  input: z.object({}),
  output: recapKeyState,
});

const time = (value: string | null | undefined) => { const at = value ? Date.parse(value) : NaN; return Number.isFinite(at) ? at : null; };
/** Two instants, either possibly missing: the same when both are missing or both name the same millisecond. */
export const sameInstant = (a: string | null | undefined, b: string | null | undefined) => time(a) === time(b);

/** What a screen draws for an Agent's recap: `fresh` (about the turn it shows), `stale` (a turn since) or `updating`. */
export interface RecapLook { summary: string | null; next: string | null; reply: string | null; at: string | null; runner: string | null; state: "fresh" | "stale" | "updating" }
/**
 * An Agent's recap against the turn a screen shows: when the plugin saw it start and end (`endedAt` left out where the screen
 * does not know it, the badge's popover) and whether a turn runs now. Only a fresh recap offers its suggested reply. Null:
 * nothing to draw.
 */
export function recapLook(view: RecapView | null | undefined, turn: { startedAt?: string | null; endedAt?: string | null; running?: boolean }): RecapLook | null {
  if (!view) return null;
  const updating = view.state !== "idle";
  if (!view.summary) return updating ? { summary: null, next: null, reply: null, at: null, runner: view.runner, state: "updating" } : null;
  const same = sameInstant(view.roundAt, turn.startedAt) && (turn.endedAt === undefined || sameInstant(view.endedAt, turn.endedAt));
  const fresh = !updating && !view.stale && same && !turn.running;
  return { summary: view.summary, next: view.next, reply: fresh ? view.reply : null, at: view.at, runner: view.runner, state: updating ? "updating" : fresh ? "fresh" : "stale" };
}

/** Text compared for sameness: case and width folded, spaces and punctuation set aside. */
const plainText = (text: string) => foldFind(text).replace(/[\s.,!?;:'"`~()[\]{}<>_-]+|[。，、！？；：…“”‘’「」『』（）【】《》]+/g, "");
/**
 * A recap's suggested reply as one more quick reply (AI 建议), sent word for word; null when there is none or it says what one
 * of the rule buttons already sends (compared as plain text, case, width, spaces and punctuation aside).
 */
export function aiReply(suggestion: string | null | undefined, rules: readonly QuickReply[]): QuickReply | null {
  const text = suggestion?.trim(), plain = text ? plainText(text) : "";
  if (!text || !plain || rules.some(rule => plainText(rule.text) === plain || plainText(quickReplyText(rule)) === plain)) return null;
  return { key: "ai", text, tone: "fuchsia", icon: "Sparkles", rearm: true, ai: true };
}

/** The host's recaps by Agent; `revision` is the server's, sent back so an unchanged list costs a few bytes. */
export interface RecapState { enabled: boolean; suggestions: boolean; revision: string; byAgent: ReadonlyMap<string, RecapView>; busy: boolean }

/** A full answer replaces the list, an unchanged one keeps it; an Agent whose recap did not change keeps the same object. */
export function mergeRecaps(previous: RecapState | undefined, answer: RecapAnswer): RecapState {
  if (answer.mode === "unchanged") return previous ? { ...previous, revision: answer.revision } : { enabled: false, suggestions: false, revision: answer.revision, byAgent: new Map(), busy: false };
  const byAgent = new Map<string, RecapView>();
  for (const view of answer.recaps) {
    const before = previous?.byAgent.get(view.agentId);
    byAgent.set(view.agentId, before && JSON.stringify(before) === JSON.stringify(view) ? before : view);
  }
  return { enabled: answer.enabled, suggestions: answer.suggestions, revision: answer.revision, byAgent, busy: answer.recaps.some(view => view.state !== "idle") };
}
