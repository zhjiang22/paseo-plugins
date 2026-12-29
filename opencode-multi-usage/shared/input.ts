import { z } from "zod";

/** Opaque locator for one API Key in the plugin's settings document. */
export const accountInputSchema = z
  .object({
    accountId: z.string().min(1).max(64),
    /** Short non-reversible Key fingerprint so changing a Key starts a new usage cache entry. */
    fingerprint: z
      .string()
      .regex(/^[a-f0-9]{12}$/)
      .optional(),
  })
  .strict();

export type AccountInput = z.infer<typeof accountInputSchema>;
