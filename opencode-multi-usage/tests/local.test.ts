import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readLocalOpenCodeSecrets } from "../server/local.js";

const server = "https://opencode.ai/console";

function json(value: unknown): { stdout: string } {
  return { stdout: JSON.stringify(value) };
}

describe("readLocalOpenCodeSecrets", () => {
  it("keeps only active Console logins on opencode.ai and reads the auth.json fallback", async () => {
    const authPaths: string[] = [];
    const secrets = await readLocalOpenCodeSecrets({
      env: { XDG_DATA_HOME: "/data" },
      home: "/home/user",
      readText: async (path) => {
        authPaths.push(path);
        return JSON.stringify({ "opencode-go": { type: "api", key: "file-fallback" } });
      },
      exec: async () => ({
        stdout: JSON.stringify([
          {
            integrationID: "opencode",
            active: true,
            value: { type: "oauth", access: "console-access", expires: 0, metadata: { orgID: "org_abc" } },
          },
          {
            integrationID: "opencode-go",
            active: true,
            value: { type: "key", key: "active-go-key", metadata: { server } },
          },
          {
            integrationID: "opencode-go",
            active: false,
            value: { type: "key", key: "inactive-key", metadata: { server } },
          },
          {
            integrationID: "opencode",
            active: true,
            value: { type: "key", key: "other-server-key", metadata: { server: "https://other.example" } },
          },
          {
            integrationID: "opencode-go",
            active: false,
            value: { type: "key", key: "inactive-other", metadata: { server } },
          },
        ]),
      }),
    });

    expect(secrets).toEqual(["console-access", "active-go-key"]);
    expect(authPaths).toEqual([]);
    expect(secrets).not.toContain("inactive-key");
    expect(secrets).not.toContain("inactive-other");
    expect(secrets).not.toContain("other-server-key");
    expect(secrets).not.toContain("file-fallback");
  });

  it("falls back to auth.json's OpenCode Go key for OpenCode 1 or when export fails", async () => {
    const secrets = await readLocalOpenCodeSecrets({
      env: { XDG_DATA_HOME: "/data" },
      readText: async () => JSON.stringify({ "opencode-go": { type: "api", key: "v1-key" } }),
      exec: async () => {
        throw new Error("opencode 1 has no export");
      },
    });
    expect(secrets).toEqual(["v1-key"]);
  });

  it("uses auth.json when OpenCode 2 has no active opencode-go credential", async () => {
    const secrets = await readLocalOpenCodeSecrets({
      env: { XDG_DATA_HOME: "/data" },
      readText: async () => JSON.stringify({ "opencode-go": { type: "api", key: "file-key" } }),
      exec: async () => json([]),
    });
    expect(secrets).toEqual(["file-key"]);
  });

  it("uses the home directory default when XDG_DATA_HOME is absent", async () => {
    const paths: string[] = [];
    const secrets = await readLocalOpenCodeSecrets({
      env: { HOME: "/Users/example" },
      readText: async (path) => {
        paths.push(path);
        return JSON.stringify({ "opencode-go": { type: "api", key: "mac-key" } });
      },
      exec: async () => {
        throw new Error("missing");
      },
    });
    expect(secrets).toEqual(["mac-key"]);
    expect(paths[0]).toBe(join("/Users/example", ".local", "share", "opencode", "auth.json"));
  });

  it("returns no local secrets on unreadable or missing storage", async () => {
    const secrets = await readLocalOpenCodeSecrets({
      exec: async () => {
        throw new Error("missing");
      },
      readText: async () => {
        throw new Error("missing");
      },
    });
    expect(secrets).toEqual([]);
  });
});
