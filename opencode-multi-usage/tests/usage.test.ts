import { describe, expect, it, vi } from "vitest";
import { accountsSettings } from "../shared/settings.js";
import { discoverAccounts, fetchAccountUsage, type SettingsHandle } from "../server/usage.js";

type Account = { id: string; label: string; apiKey: string };

function ready(
  accounts: Account[],
  ignoreLocalOpenCode = true,
): SettingsHandle {
  const state = {
    status: "ready" as const,
    revision: "rev-1",
    values: { accounts, ignoreLocalOpenCode },
  };
  return { read: async () => state, subscribe: () => () => {} } as unknown as SettingsHandle;
}

function consolePayload(usedPct: number) {
  return {
    product: "go",
    access: {
      meters: {
        fiveHour: {
          limitMicroCents: "1000",
          usedMicroCents: String(usedPct * 10),
          resetsAt: "2026-12-25T10:00:00.000Z",
        },
        week: {
          limitMicroCents: 1000,
          usedMicroCents: 250,
          resetsAt: "2026-12-30T00:00:00.000Z",
        },
        month: {
          limitMicroCents: 1000,
          usedMicroCents: 500,
          resetsAt: "2027-01-01T00:00:00.000Z",
        },
      },
    },
  };
}

describe("OpenCode Multi usage source", () => {
  it("does not read local OpenCode by default and lists configured Keys as authoritative", async () => {
    const local = vi.fn(async () => ["local-key"]);
    const settings = ready([
      { id: "acct_local", label: "github", apiKey: "local-key" },
      { id: "acct_other", label: "backup", apiKey: "other-key" },
    ]);
    const accounts = await discoverAccounts(settings, local);

    expect(local).not.toHaveBeenCalled();
    expect(accounts.map((account) => account.label)).toEqual(["github", "backup"]);
    expect(accounts[0]?.input).toEqual({
      accountId: "acct_local",
      fingerprint: expect.stringMatching(/^[a-f0-9]{12}$/),
    });
    expect(JSON.stringify(accounts)).not.toContain("local-key");
    expect(JSON.stringify(accounts)).not.toContain("other-key");
  });

  it("reads local OpenCode and hides a matching configured Key only when ignoreLocalOpenCode is off", async () => {
    const local = vi.fn(async () => ["local-key"]);
    const settings = ready(
      [
        { id: "acct_local", label: "github", apiKey: "local-key" },
        { id: "acct_other", label: "", apiKey: "other-key" },
      ],
      false,
    );
    const accounts = await discoverAccounts(settings, local);

    expect(local).toHaveBeenCalledTimes(1);
    expect(accounts.map((account) => account.label)).toEqual(["Key 1"]);
    expect(accounts[0]?.input).toMatchObject({ accountId: "acct_other" });
  });

  it("shows every configured Key when local detection fails", async () => {
    const settings = ready(
      [
        { id: "acct_local", label: "github", apiKey: "local-key" },
        { id: "acct_other", label: "backup", apiKey: "other-key" },
      ],
      false,
    );
    const accounts = await discoverAccounts(settings, async () => {
      throw new Error("local read failed");
    });
    expect(accounts.map((account) => account.label)).toEqual(["github", "backup"]);
  });

  it("keeps only the first entry for duplicate API Keys", async () => {
    const settings = ready([
      { id: "acct_a", label: "first", apiKey: "same-key" },
      { id: "acct_b", label: "second", apiKey: "same-key" },
    ]);
    const accounts = await discoverAccounts(settings, async () => []);
    expect(accounts.map((account) => account.label)).toEqual(["first"]);
    expect(accounts[0]?.input).toMatchObject({ accountId: "acct_a" });
  });

  it("keeps account keys stable but changes fingerprints when a Key changes", async () => {
    const first = await discoverAccounts(
      ready([{ id: "acct_a", label: "A", apiKey: "key-one" }]),
      async () => [],
    );
    const second = await discoverAccounts(
      ready([{ id: "acct_a", label: "A", apiKey: "key-two" }]),
      async () => [],
    );
    expect(first[0]?.key).toBe(second[0]?.key);
    const firstInput = first[0]?.input as { accountId: string; fingerprint: string };
    const secondInput = second[0]?.input as { accountId: string; fingerprint: string };
    expect(firstInput.accountId).toBe(secondInput.accountId);
    expect(firstInput.fingerprint).not.toBe(secondInput.fingerprint);
  });

  it("reads exact Console meters first and falls back to the usage API", async () => {
    const settings = ready([{ id: "acct_a", label: "A", apiKey: "fake-key" }]);

    const urls: string[] = [];
    const consoleResult = await fetchAccountUsage(settings, { accountId: "acct_a" }, async (url) => {
      urls.push(String(url));
      return new Response(JSON.stringify(consolePayload(42)), { status: 200 });
    });
    expect(urls).toEqual(["https://opencode.ai/console/api/go/status"]);
    expect(consoleResult.status).toBe("available");
    if (consoleResult.status === "available") {
      expect(consoleResult.windows.map((window) => [window.id, window.usedPct])).toEqual([
        ["rolling", 42],
        ["weekly", 25],
        ["monthly", 50],
      ]);
    }

    const fallbackUrls: string[] = [];
    const fallbackResult = await fetchAccountUsage(
      settings,
      { accountId: "acct_a" },
      async (url, init) => {
        fallbackUrls.push(String(url));
        if (fallbackUrls.length === 1) return new Response("{}", { status: 401 });
        expect(init?.headers).toMatchObject({ Authorization: "Bearer fake-key" });
        return new Response(
          JSON.stringify({
            usage: {
              rolling: { status: "ok", percent: 12.5, resetsAt: "2026-12-25T10:00:00.000Z" },
              weekly: { status: "ok", percent: 71, resetsAt: "2026-12-30T00:00:00.000Z" },
              monthly: { status: "rate-limited", percent: 91, resetsAt: "2027-01-01T00:00:00.000Z" },
            },
          }),
          { status: 200 },
        );
      },
    );
    expect(fallbackUrls).toEqual([
      "https://opencode.ai/console/api/go/status",
      "https://opencode.ai/zen/go/v1/usage",
    ]);
    expect(fallbackResult.status).toBe("available");
    if (fallbackResult.status === "available") {
      expect(fallbackResult.windows.map((window) => [window.id, window.usedPct])).toEqual([
        ["rolling", 12.5],
        ["weekly", 71],
        ["monthly", 91],
      ]);
    }

    const rejected = await fetchAccountUsage(
      settings,
      { accountId: "acct_a" },
      async () => new Response("{}", { status: 401 }),
    );
    expect(rejected).toEqual({
      status: "unavailable",
      problem: { kind: "rejected", status: 401, refreshedBy: "opencode" },
    });
  });

  it("rejects missing accounts and invalid settings", async () => {
    const settings = ready([{ id: "acct_a", label: "A", apiKey: "fake-key" }]);
    await expect(fetchAccountUsage(settings, { accountId: "gone" })).rejects.toThrow(
      /no longer exists/,
    );

    const invalid = {
      read: async () => ({
        status: "invalid" as const,
        revision: "rev-1",
        error: "bad",
      }),
      subscribe: () => () => {},
    } as unknown as SettingsHandle;
    await expect(discoverAccounts(invalid, async () => [])).rejects.toThrow(/invalid: bad/);
  });

  it("migrates v1 and v2 settings keeping accounts and ignoring local OpenCode by default", () => {
    for (const [version, values] of [
      [1, { accounts: [{ id: "acct_a", label: "A", apiKey: "key-a" }] }],
      [2, { accounts: [{ id: "acct_a", label: "A", apiKey: "key-a" }], detectLocalOpenCode: true }],
    ] as const) {
      const migrated = accountsSettings.migrate?.(values, version);
      const parsed = accountsSettings.schema.parse(migrated);
      expect(parsed.ignoreLocalOpenCode).toBe(true);
      expect(parsed.accounts).toHaveLength(1);
      expect(parsed.accounts[0]?.label).toBe("A");
    }
  });

  it("rejects duplicate accounts and duplicate API keys", () => {
    const accounts = [
      { id: "acct_a", label: "", apiKey: "same-key" },
      { id: "acct_b", label: "", apiKey: "same-key" },
    ];
    expect(() => accountsSettings.schema.parse({ accounts })).toThrow();
    expect(() =>
      accountsSettings.schema.parse({
        accounts: [
          { id: "acct_a", label: "", apiKey: "one-key" },
          { id: "acct_a", label: "", apiKey: "two-key" },
        ],
      }),
    ).toThrow();
  });
});

