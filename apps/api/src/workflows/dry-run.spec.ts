import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { EgressRequest, EgressResponse } from "../http-connections/http-egress";
import type { IssueTrackerClient } from "../issue-trackers";
import { DRY_RUN_SENT_METHODS, dryNotifier, drySender, dryTracker, NotSent, type WouldSend } from "./dry-run";

const answer: EgressResponse = { status: 200, headers: {}, body: Buffer.from("{}"), truncated: false, address: "203.0.113.1" };

function request(method: string, body?: string): EgressRequest {
  return {
    url: new URL("https://tracker.example.test/api/items?token=q1"),
    method,
    headers: { authorization: "Bearer s3cret", "x-api-key": "k3y" },
    ...(body !== undefined ? { body } : {}),
    timeoutMs: 1_000,
    maxBytes: 1_024,
    allowPrivate: false,
  };
}

async function refusal(promise: Promise<unknown>): Promise<WouldSend> {
  try {
    await promise;
  } catch (error: unknown) {
    if (error instanceof NotSent) return error.wouldSend;
    throw error;
  }
  throw new Error("It was sent");
}

describe("[TC-PDFLOW-269] a dry run's way out sends what reads and records what writes, without secrets", () => {
  it("sends GET and HEAD as they are and holds back every other method, in any case", async () => {
    expect(DRY_RUN_SENT_METHODS).toEqual(["GET", "HEAD"]);
    const sent: string[] = [];
    const told: WouldSend[] = [];
    const send = drySender(async (given) => (sent.push(given.method), answer), { textMax: 64, told: (wouldSend) => told.push(wouldSend) });
    expect(await send(request("GET"))).toBe(answer);
    expect(await send(request("HEAD"))).toBe(answer);
    for (const method of ["POST", "put", "Patch", "DELETE", "OPTIONS"]) await refusal(send(request(method, "{}")));
    expect(sent).toEqual(["GET", "HEAD"]);
    expect(told.map((entry) => (entry.kind === "http" ? entry.method : entry.kind))).toEqual(["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
  });

  it("keeps the method, the path and the body, never a header, the address or the query", async () => {
    const send = drySender(async () => answer, { textMax: 64, told: () => undefined });
    const kept = await refusal(send(request("POST", '{"title":"x"}')));
    expect(kept).toEqual({ kind: "http", method: "POST", path: "/api/items", body: '{"title":"x"}' });
    const text = JSON.stringify(kept);
    for (const secret of ["s3cret", "k3y", "authorization", "tracker.example.test", "token", "q1"]) expect(text, secret).not.toContain(secret);
    expect(await refusal(send(request("DELETE")))).toEqual({ kind: "http", method: "DELETE", path: "/api/items" });
  });

  it("cuts on whole characters and says when it cut", async () => {
    const send = drySender(async () => answer, { textMax: 4, told: () => undefined });
    expect(await refusal(send(request("POST", "abc\u{1F680}def")))).toEqual({ kind: "http", method: "POST", path: "/api/items", body: "abc\u{1F680}", truncated: true });
    expect(await refusal(send(request("POST", "ab\u{1F680}")))).toEqual({ kind: "http", method: "POST", path: "/api/items", body: "ab\u{1F680}" });
    const notifier = dryNotifier({ textMax: 3, told: () => undefined });
    const notice = { organizationId: "o", ownerId: "u", workflowId: "w", runId: "r", nodeId: "n", title: "ok", message: "x\u{1F680}\u{1F680}y", level: "info" as const };
    expect(await refusal(notifier.notify(notice))).toEqual({ kind: "notify", title: "ok", message: "x\u{1F680}\u{1F680}", level: "info", truncated: true });
  });

  it("finds through the tracker and holds back every change", async () => {
    const found: unknown[] = [];
    const real: IssueTrackerClient = {
      find: async (query) => (found.push(query), null),
      recent: async () => {
        throw new Error("not read here");
      },
      get: async () => {
        throw new Error("not read here");
      },
      candidates: () => {
        throw new Error("not read here");
      },
      account: async () => ({ id: "octo" }),
      lastComment: async () => null,
      replies: () => {
        throw new Error("not read here");
      },
      update: async () => {
        throw new Error("a dry run changed an issue");
      },
    };
    const told: WouldSend[] = [];
    const client = dryTracker(real, { textMax: 8, told: (wouldSend) => told.push(wouldSend) });
    const query = { project: "acme/app", labels: [], author: null, jql: null, order: "oldest" as const };
    expect(await client.find(query)).toBeNull();
    // Whose the connection is and who wrote last are read for real too.
    expect([await client.account(), await client.lastComment({ key: "acme/app#5" })]).toEqual([{ id: "octo" }, null]);
    expect(found).toEqual([query]);
    const change = { addLabels: ["working"], removeLabels: ["ready"], assignee: "anna", status: "Done", comment: "Taking it now" };
    const kept = await refusal(client.update("APP-1", change));
    expect(kept).toEqual({ kind: "issue", key: "APP-1", addLabels: ["working"], removeLabels: ["ready"], assignee: "anna", status: "Done", comment: "Taking i", truncated: true });
    // A change that leaves the assignee alone says so, as null.
    expect(await refusal(client.update("APP-2", { addLabels: [], removeLabels: [], status: null, comment: null }))).toEqual({ kind: "issue", key: "APP-2", addLabels: [], removeLabels: [], assignee: null, status: null, comment: null });
    expect(told).toHaveLength(2);
    expect(told[0]).toEqual(kept);
  });
});

describe("[TC-PDFLOW-270] every way a step reaches an outside service goes through the engine's outward()", () => {
  it("reads the sender, the file transfers, the claims, the notifier and the tracker client only inside outward()", () => {
    const source = readFileSync(join(__dirname, "workflow-engine.ts"), "utf8");
    const method = source.indexOf("  private outward(");
    expect(method, "outward() is where the engine reaches outside").toBeGreaterThan(0);
    // From its doc comment, which names them, to its closing brace.
    const start = source.lastIndexOf("/**", method);
    const end = source.indexOf("\n  }\n", method);
    const outside = source.slice(0, start) + source.slice(end);
    // ⚠ A STEP THAT READ THESE ITSELF WOULD SEND IN A DRY RUN. Add a way out to outward() instead.
    const ways = [
      /\bdeps\.http\b/g,
      /\{[^}]*\bhttp\b[^}]*\}\s*=\s*this\.deps/g,
      /\bdeps\.transfers\b/g,
      /\{[^}]*\btransfers\b[^}]*\}\s*=\s*this\.deps/g,
      /\bdeps\.claims\b/g,
      /\bdispatch\.setRunTags\b/g,
      /\{[^}]*\bclaims\b[^}]*\}\s*=\s*this\.deps/g,
      /\bports\.notifier\b/g,
      /\bissueTrackerClient\(/g,
      /\{[^}]*\bnotifier\b[^}]*\}\s*=\s*this\.ports/g,
    ];
    for (const way of ways) expect(outside.match(way) ?? [], String(way)).toEqual([]);
    expect(source.slice(start, end)).toContain("if (!run.dryRun) return");
  });
});
