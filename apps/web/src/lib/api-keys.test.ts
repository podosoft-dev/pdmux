import { describe, expect, it } from "vitest";
import { createApiKey, grantableScopes, grantableTiers, hasAdminRole, listApiKeys, messageAt, revokeApiKey } from "./api-keys";

describe("personal API keys", () => {
  it("calls the account key routes", async () => {
    const calls: Array<[string, string, unknown?]> = [];
    const client = {
      get: <T>(path: string): Promise<T> => {
        calls.push(["GET", path]);
        return Promise.resolve([] as unknown as T);
      },
      post: <T>(path: string, body?: unknown): Promise<T> => {
        calls.push(["POST", path, body]);
        return Promise.resolve({} as T);
      },
      del: <T>(path: string): Promise<T> => {
        calls.push(["DELETE", path]);
        return Promise.resolve(undefined as unknown as T);
      },
    };

    await listApiKeys(client);
    await createApiKey(client, { name: "ci", tier: "read", scopes: [] });
    await revokeApiKey(client, "id/with slash");

    expect(calls).toEqual([
      ["GET", "/account/api-keys"],
      ["POST", "/account/api-keys", { name: "ci", tier: "read", scopes: [] }],
      ["DELETE", "/account/api-keys/id%2Fwith%20slash"],
    ]);
  });

  it("offers the admin tier and adminOnly scopes only to administrators", () => {
    const scopes = [
      { id: "approve", labelKey: "a", adminOnly: false },
      { id: "manage", labelKey: "b", adminOnly: true },
    ];
    expect(hasAdminRole("user, admin")).toBe(true);
    expect(hasAdminRole("administrator")).toBe(false);
    expect(hasAdminRole(null)).toBe(false);
    expect(grantableTiers(false)).toEqual(["read", "write"]);
    expect(grantableTiers(true)).toEqual(["read", "write", "admin"]);
    expect(grantableScopes(scopes, false).map((scope) => scope.id)).toEqual(["approve"]);
    expect(grantableScopes(scopes, true).map((scope) => scope.id)).toEqual(["approve", "manage"]);
  });

  it("looks a scope label up by its dotted key", () => {
    const messages = { workflows: { scopes: { approve: "Approve runs" } } };
    expect(messageAt(messages, "workflows.scopes.approve", "x")).toBe("Approve runs");
    expect(messageAt(messages, "workflows.scopes.missing", "workflow:missing")).toBe("workflow:missing");
    expect(messageAt(messages, "workflows.scopes", "fallback")).toBe("fallback");
  });
});
