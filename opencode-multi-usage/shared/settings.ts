import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

const accountSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  label: z.string().trim().max(80).default(""),
  apiKey: z.string().trim().min(1).max(512),
});

const schema = z
  .object({
    accounts: z.array(accountSchema).max(50).default([]),
    /**
     * On by default: the keys configured here are authoritative and local OpenCode storage is not
     * read. Turn it off to read the local OpenCode login and hide configured Keys that match it.
     */
    ignoreLocalOpenCode: z.boolean().default(true),
  })
  .superRefine((values, context) => {
    const ids = new Set<string>();
    const keys = new Set<string>();
    for (const [index, account] of values.accounts.entries()) {
      if (ids.has(account.id)) {
        context.addIssue({
          code: "custom",
          message: "Duplicate account id",
          path: ["accounts", index, "id"],
        });
      }
      ids.add(account.id);
      if (keys.has(account.apiKey)) {
        context.addIssue({
          code: "custom",
          message: "Duplicate API Key",
          path: ["accounts", index, "apiKey"],
        });
      }
      keys.add(account.apiKey);
    }
  });

export const accountsSettings = defineSettings({
  id: "accounts",
  scope: "host",
  version: 3,
  schema,
  migrate(values) {
    if (typeof values === "object" && values !== null && "accounts" in values) {
      return { accounts: values.accounts, ignoreLocalOpenCode: true };
    }
    return { accounts: [], ignoreLocalOpenCode: true };
  },
});

export type AccountsSettings = z.infer<typeof accountsSettings.schema>;
