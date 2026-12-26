import { describe, expect, it, spyOn } from "bun:test";

import type { ApiKeyVerifier } from "../api-key/api-key-verifier";
import { MemoryCacheStore } from "@podosoft/podokit-runtime";
import { ServiceRegistry } from "../core/services";
import { RATE_LIMIT_IDENTITY_EXTENSION, RateLimitIdentity } from "../rate-limit/rate-limit.identity";
import { CacheRateLimitStorage, RateLimiter } from "../rate-limit/rate-limit.module";
import type { ConversationService } from "../conversations/conversations.service";
import * as stages from "../issue-trackers/stage-values";
import { ApiConversationTools } from "./conversation-tools";
import { ApiRecordTools, bounded, type RecordToolDeps } from "./record-tools";
import { routeBudget } from "./route-budget";

/** What the live tests' API cannot be made to do: a tracker that answers, and a chat message somebody else wrote. */

const identity = { keyId: "k1", keyName: "deploy", userId: "u1", organizationId: "org-1", effectiveTier: "operate" } as const;

function records(over: Partial<RecordToolDeps> = {}): ApiRecordTools {
  return new ApiRecordTools(identity, {
    tier: "operate",
    workflows: () => ({}) as never,
    admin: () => ({ assertMayReadFleetSetup: async () => undefined, connections: { list: async () => [{ id: "c1", name: "tracker" }], resolveById: async () => ({}) } }) as never,
    pictures: null,
    typable: async () => undefined,
    budget: undefined,
    listed: async () => undefined,
    audit: () => undefined,
    ...over,
  });
}

describe("[TC-PDMCP-577] a tracker's stages through a tool", () => {
  it("[TC-PDMCP-578] cuts long names by code points and long lists, and says so", async () => {
    const long = `${"a".repeat(199)}\u{1F600}tail`;
    const asked = spyOn(stages, "stageValues").mockResolvedValue({ kind: "github", labels: [long, ...Array.from({ length: 600 }, () => "bug")] });
    try {
      const answer = (await records().stageValues("tracker", {})) as { labels: string[]; cut?: boolean };
      expect([answer.cut, answer.labels.length, answer.labels[0]]).toEqual([true, 500, `${"a".repeat(199)}\u{1F600}`]);
    } finally {
      asked.mockRestore();
    }
    expect(bounded({ labels: ["bug"] })).toEqual({ labels: ["bug"] });
  });

  it("[TC-PDMCP-577] passes nothing of an unexpected failure on, and asks nothing for a read key or without the right to set up hosts", async () => {
    const asked = spyOn(stages, "stageValues").mockRejectedValue(new Error("bad header authorization: Bearer hidden-value"));
    try {
      const failure = (await records().stageValues("tracker", {}).catch((error: unknown) => error)) as Error;
      expect(failure).toMatchObject({ code: "ISSUE_STAGES_FAILED" });
      expect(JSON.stringify([failure, failure.message, String(failure.cause)])).not.toContain("hidden-value");
      asked.mockClear();
      await expect(records({ tier: "read" }).stageValues("tracker", {})).rejects.toMatchObject({ code: "MCP_TIER_INSUFFICIENT" });
      const refused = records({ admin: () => ({ assertMayReadFleetSetup: async () => Promise.reject(new Error("FLEET_ADMIN_REQUIRED")), connections: {} }) as never });
      await expect(refused.stageValues("tracker", {})).rejects.toThrow("FLEET_ADMIN_REQUIRED");
      expect(asked).not.toHaveBeenCalled();
    } finally {
      asked.mockRestore();
    }
  });
});

describe("[TC-PDMCP-579] a chat message that is not the key's to withdraw", () => {
  const removed: unknown[][] = [];
  const tools = (message: { mine: boolean; state: string }): ApiConversationTools => new ApiConversationTools(identity, {
    tools: {
      actions: {} as never,
      service: {
        detail: async () => ({ conversation: { id: "c1", name: "work", hostLabel: "box" }, outgoing: [{ id: "o1", text: "hello", ...message }] }),
        removeOutgoing: async (...asked: unknown[]) => void removed.push(asked.slice(1)),
      } as unknown as ConversationService,
    },
    permitted: async () => ({ id: "p1", name: "conversations:use", expiresAt: new Date() }),
    nameOf: async () => "Pat",
    audit: () => undefined,
  });

  it("[TC-PDMCP-579] is refused at the plan when somebody else wrote it", async () => {
    await expect(tools({ mine: false, state: "waiting" }).withdrawPlan("c1", "o1")).rejects.toMatchObject({ code: "OUTGOING_NOT_YOURS" });
    expect(removed).toEqual([]);
  });

  it("[TC-PDMCP-579] says at the plan that a message being handed over may be too late to take back", async () => {
    const plan = await tools({ mine: true, state: "waiting" }).withdrawPlan("c1", "o1");
    expect(plan.willDestroy[0]?.note).toContain("too late (OUTGOING_SENDING)");
  });

  it("[TC-PDMCP-579] takes back only what still waits, and says that an unsure one may have arrived", async () => {
    expect(await tools({ mine: true, state: "waiting" }).withdraw("c1", "o1")).toEqual({ withdrawn: true });
    const unsure = await tools({ mine: true, state: "uncertain" }).withdraw("c1", "o1");
    expect(unsure).toMatchObject({ cleared: true, was: "uncertain", note: expect.stringContaining("may have reached") });
    expect(removed).toEqual([["c1", "o1", "waiting"], ["c1", "o1", undefined]]);
  });
});

describe("[TC-PDMCP-576] [TC-PDMCP-580] the host's files and sessions are reached as the access decision says", () => {
  const read: unknown[] = [];
  const workflows = (hostScope: (session: unknown, hostId: string) => Promise<string>) => () => ({
    service: { stepOfRun: async () => ({ id: "s1", hostId: "h1" }) },
    conversations: { hostScope, reader: { read: async (question: { host: unknown }) => void read.push(question.host) } },
  }) as never;

  it("[TC-PDMCP-576] reads in the scope that decision answers, and nothing when it refuses", async () => {
    await records({ workflows: workflows(async () => "home-of-the-host") }).stepConversation("r1", "s1", {});
    const refusal = records({ workflows: workflows(async () => Promise.reject(new Error("HOST_NOT_FOUND"))) });
    await expect(refusal.stepConversation("r1", "s1", {})).rejects.toThrow("HOST_NOT_FOUND");
    expect(read).toEqual([{ scope: "home-of-the-host", id: "h1" }]);
  });

  it("[TC-PDMCP-580] puts the picture in the scope that decision answers, and nowhere when it refuses", async () => {
    const taken: unknown[] = [];
    const put = (scopeFor: () => Promise<string>) => records({
      pictures: { scopeFor, service: { take: async (scope: string, hostId: string) => { taken.push([scope, hostId]); return { path: "/p", width: 1, height: 1, bytes: new Uint8Array(1), type: "png" }; } } },
    }).putPicture({ hostId: "h1", backend: "tmux", tmuxId: "$3", data: "AAAA" });
    await put(async () => "home-of-the-host");
    await expect(put(async () => Promise.reject(new Error("HOST_NOT_FOUND")))).rejects.toThrow("HOST_NOT_FOUND");
    expect(taken).toEqual([["home-of-the-host", "h1"]]);
  });
});

describe("[TC-PDMCP-583] a tool's call counted as its route's", () => {
  it("[TC-PDMCP-583] names the caller as the limiter names the same key's REST call, whatever rule it has for that", async () => {
    const services = new ServiceRegistry();
    services.register(RATE_LIMIT_IDENTITY_EXTENSION, { validatedApiKeyId: async (_request, key) => `id-of-${key}` });
    const limiter = new RateLimiter(
      { keyPrefix: "pdmux:test:tool", ttlSeconds: 60, limit: 300, authTtlSeconds: 60, authLimit: 20, runtimeLimit: 1000, storageTimeoutMs: 1000, unavailableRetryAfterSeconds: 1 },
      new RateLimitIdentity({ isValid: () => false } as unknown as ApiKeyVerifier, services, undefined),
      new CacheRateLimitStorage(new MemoryCacheStore()),
    );
    const route = { method: "POST", pathPrefix: "/terminal/:hostId/sessions/picture", profile: { name: "two", limit: 2, ttlSeconds: 60 } };
    limiter.routes.register(route);
    const count = routeBudget(limiter, new Request("http://localhost/mcp", { method: "POST", headers: { authorization: "Bearer k-one" } }));
    const rest = (): Promise<unknown> => limiter.enforce({ request: new Request("http://localhost/terminal/h/sessions/picture", { method: "POST", headers: { "x-api-key": "k-one" } }), setHeader: () => undefined });
    await rest();
    await count(route, { hostId: "h" });
    await expect(count(route, { hostId: "h" })).rejects.toMatchObject({ code: "RATE_LIMIT_EXCEEDED" });
  });
});
