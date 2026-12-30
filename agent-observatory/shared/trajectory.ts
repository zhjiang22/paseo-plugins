import { z } from "zod";

export const trajectoryRowSchema = z.object({
  ref: z.string(), epoch: z.string(), seqStart: z.number(), seqEnd: z.number(),
  at: z.string().nullable(), turnId: z.string().nullable(), kind: z.string(), text: z.string(),
  toolName: z.string().nullable(), toolStatus: z.string().nullable(),
});
export const sessionTrajectorySchema = z.object({
  agent: z.object({ id: z.string(), title: z.string(), provider: z.string(), model: z.string().nullable(),
    cwd: z.string().nullable(), workspaceId: z.string().nullable(), archivedAt: z.string().nullable(),
    status: z.string(), attentionReason: z.string().nullable() }),
  project: z.object({ id: z.string(), name: z.string(), rootPath: z.string().nullable() }).nullable(),
  capturedAt: z.string(), rows: z.array(trajectoryRowSchema).max(1500),
  coverage: z.object({ complete: z.boolean(), hasOlder: z.boolean(), hasNewer: z.boolean(), gap: z.boolean(),
    truncated: z.boolean(), reason: z.string().nullable(), projectedItems: z.number(), characters: z.number(), pages: z.number(),
    firstAt: z.string().nullable(), lastAt: z.string().nullable(), epoch: z.string(), endSeq: z.number().int().nonnegative().optional() }),
  counts: z.object({ userTurns: z.number(), assistantMessages: z.number(), tools: z.number(), toolFailures: z.number(),
    errors: z.number(), observedTurnIds: z.number() }),
  completionEvidence: z.object({ kind: z.enum(["attention_finished", "none"]), at: z.string().nullable() }),
});
/**
 * A page of a web row as the row's evidence text shows it: masked, on one line, then cut. `page` numbers pages by the exact URL
 * Paseo recorded, which nothing here holds; the number means nothing outside the run that gave it. `link`: an http(s) URL shown whole.
 */
export interface WebPage { page: number; title: string; url: string; link: boolean }
/**
 * What a search (`query`) or a page fetch (`query` null) holds of the web (#73): its pages and, for a fetch, the parts of the
 * page's recorded text that the evidence keeps. It stays in the server's memory, beside the row: never in a prompt, a report or a log.
 */
export interface WebRow { query: string | null; pages: WebPage[]; text: string[] }
export type TrajectoryRow = z.infer<typeof trajectoryRowSchema> & {
  web?: WebRow;
  /** A running tool may have emitted a partial result. Keep this independent of the text of its command. */
  hasOutput?: true;
  /** Reflect only. Fingerprint of the masked evidence before variable excerpt budgets. */
  summaryHash?: string;
  /**
   * Local recheck only, never stored or sent. `call`: a hash of what the call asked for. `folder`: where it ran, "" when that makes no
   * difference, null when the provider does not say. Never infer a tool invocation by parsing untrusted output.
   */
  operation?: { kind: string; target: string; call: string; folder: string | null; exitCode?: number };
};
export const reflectionStateSchema = z.object({
  status: z.string().nullable(), activeTurnId: z.string().nullable(),
  waitingOn: z.number().int().nonnegative().nullable(), pendingPermissions: z.number().int().nonnegative().nullable(),
});
export type SessionTrajectory = Omit<z.infer<typeof sessionTrajectorySchema>, "rows"> & {
  rows: TrajectoryRow[];
  /** Server-only. Reserve instructions separately from the rolling evidence budget. */
  reflection?: { state: z.infer<typeof reflectionStateSchema>; instructions: { ref: string; text: string; truncated: boolean; summaryHash: string }[] };
};
