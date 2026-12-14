import { describe, expect, it } from "bun:test";

import { claimAuditMetadata } from "./claim-audit";
import { localClaimAudit } from "./claims-local";
import type { ClaimView } from "./claims.service";

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

describe("[TC-PDCOORD-097] what the claim code hands to the audit trail is well formed", () => {
  // What an older server stored, or a frame carried: half of an emoji. PostgreSQL's jsonb refuses it, and with it
  // the whole batch of entries (`integration/workflow-postgres.spec.ts` shows that on the database).
  const claim = {
    id: "c1",
    repo: "acme/app",
    issue: "PD-7 \ud83d",
    stage: "plan",
    paths: ["src/**"],
    owner: { name: "w3 \ude00" },
  } as unknown as ClaimView;

  it("[TC-PDCOORD-097] puts U+FFFD where half a character was, in the metadata and its extra fields, and keeps the rest", () => {
    const metadata = claimAuditMetadata(claim, { session: "$3\ud83d", hostId: "h1" });
    expect(metadata).toEqual({ repo: "acme/app", issue: "PD-7 �", stage: "plan", patterns: 1, session: "$3�", hostId: "h1" });
  });

  it("[TC-PDCOORD-097] keeps the whole entry a session's own change makes well formed, its actor's name included", () => {
    const entry = localClaimAudit("claim.set", { hostId: "h1", hostLabel: "build \ud83d", organizationId: "o", backend: "tmux", sessionKey: "$3" }, claim);
    expect(JSON.stringify(entry)).not.toMatch(/\\ud[89ab]/);
    expect(LONE_SURROGATE.test(String(entry.actorName))).toBe(false);
    expect(entry.actorName).toBe("w3 � (build �)");
    expect(entry.metadata).toMatchObject({ issue: "PD-7 �", via: "agent", session: "$3" });
  });
});
