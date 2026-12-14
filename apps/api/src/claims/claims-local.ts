import { cutText, isClaimStage } from "@pdmux/core";
import { LOCAL_OVERLAPS_MAX, type AgentLocalRequest, type LocalClaim, type LocalClaimOverlap } from "@pdmux/protocol";

import { AppException } from "../common/app-exception";
import type { AgentLocalService, LocalAnswer, LocalCaller } from "../agents/agent-local.service";
import type { AuditEntry } from "../audit/audit-events";
import type { ClaimOverlapView, ClaimSessionRef, ClaimsService, ClaimView } from "./claims.service";
import { claimAuditMetadata } from "./claim-audit";

/**
 * Work claims from a shell: `pdmux-agent claim set|check|release` in a session asks its
 * agent, and the agent asks here as that session (`agents/agent-local.service.ts`).
 *
 * The same service, limits and overlap notices as the REST and MCP paths; what differs is
 * who names the session. Over REST and MCP the caller names it; here the agent found it
 * from the calling process, and the host is the one whose connection carried the request.
 * Audited as that session on that host, with the fields the other paths record and never
 * the patterns.
 */

type ClaimOps = Pick<ClaimsService, "set" | "check" | "releaseOwn">;

function claimOf(view: ClaimView): LocalClaim {
  return { id: view.id, repo: view.repo, issue: view.issue, branch: view.branch, paths: view.paths, stage: view.stage, revision: view.revision, expiresAt: view.expiresAt };
}

function overlapOf(view: ClaimOverlapView): LocalClaimOverlap {
  return { claimId: view.claimId, issue: view.issue, branch: view.branch, stage: view.stage, owner: view.owner.name, hostLabel: view.owner.hostLabel, pairs: view.pairs, truncated: view.truncated };
}

/** At most `LOCAL_OVERLAPS_MAX` overlaps, and how many were left out. */
function overlapsOf(views: readonly ClaimOverlapView[]): { overlaps: LocalClaimOverlap[]; moreOverlaps: number } {
  return { overlaps: views.slice(0, LOCAL_OVERLAPS_MAX).map(overlapOf), moreOverlaps: Math.max(0, views.length - LOCAL_OVERLAPS_MAX) };
}

function refOf(caller: LocalCaller): ClaimSessionRef {
  return { hostId: caller.hostId, backend: caller.backend, sessionKey: caller.sessionKey };
}

function payload<T>(value: T | undefined, op: string): T {
  if (value === undefined) throw new AppException("LOCAL_REQUEST_INVALID", `A ${op} request carries no ${op}.`, 400);
  return value;
}

/** What the audit trail keeps of a local claim change: the REST fields, and which session on which host. */
export function localClaimAudit(action: string, caller: LocalCaller, claim: ClaimView, extra: Record<string, unknown> = {}): AuditEntry {
  return {
    action,
    actorId: null,
    actorName: cutText(`${claim.owner.name} (${caller.hostLabel})`, 255),
    targetType: "claim",
    targetId: claim.id,
    metadata: claimAuditMetadata(claim, { hostId: caller.hostId, ...extra, via: "agent", backend: caller.backend, session: caller.sessionKey }),
  };
}

/** Registers `claimSet`, `claimCheck` and `claimRelease`. */
export function registerClaimOperations(local: AgentLocalService, claims: ClaimOps, audit: (entry: AuditEntry) => Promise<void>): void {
  local.register("claimSet", async (caller, request: AgentLocalRequest): Promise<LocalAnswer> => {
    const input = payload(request.claimSet, "claimSet");
    if (!isClaimStage(input.stage)) throw new AppException("CLAIM_STAGE_INVALID", "The stage is plan, implement, review or merge.", 400);
    const result = await claims.set(caller.organizationId, refOf(caller), {
      repo: input.repo,
      issue: input.issue ?? null,
      branch: input.branch ?? null,
      paths: input.paths,
      stage: input.stage,
      ...(input.ttlSec !== undefined ? { ttlSec: input.ttlSec } : {}),
    });
    await audit(localClaimAudit("claim.set", caller, result.claim, { created: result.created }));
    return { code: "ok", message: "", claimSet: { claim: claimOf(result.claim), ...overlapsOf(result.overlaps), created: result.created, changed: result.changed } };
  });

  local.register("claimCheck", async (caller, request) => {
    const input = payload(request.claimCheck, "claimCheck");
    const overlaps = await claims.check(caller.organizationId, { repo: input.repo, paths: input.paths, asking: refOf(caller) });
    return { code: "ok", message: "", claimCheck: overlapsOf(overlaps) };
  });

  local.register("claimRelease", async (caller, request) => {
    const input = payload(request.claimRelease, "claimRelease");
    const released = await claims.releaseOwn(caller.organizationId, refOf(caller), input.repo);
    await audit(localClaimAudit("claim.release", caller, released));
    return { code: "ok", message: "", claimRelease: { claim: claimOf(released) } };
  });
}
