import { Elysia } from "elysia";

import { refuseUnstorableInput } from "../common/refuse-unstorable-input";
import { AppException } from "../common/app-exception";
import { readsHostContent } from "../auth/key-surface";
import { dto } from "../common/dto";
import type { AppPlugin } from "../core/services";
import { assertCanManageFleet, resolveScopeId } from "../fleet/session-scope";
import { audit, sessionFor } from "../pdmux/pdmux.http";
import { PDMUX } from "../pdmux/pdmux.services";
import { claimAuditMetadata } from "./claim-audit";
import type { ClaimSessionRef } from "./claims.service";
import { ClaimCheckDto, ClaimReleaseDto, ClaimSetDto } from "./dto/claim.dto";

/** The session a body names, as the service keys it; 400 when its id is missing. */
export function claimSessionOf(input: { hostId?: string; backend?: "native" | "tmux"; sessionId?: string; tmuxId?: string }): ClaimSessionRef {
  const sessionKey = input.backend === "native" ? input.sessionId : input.tmuxId;
  if (!input.hostId || !input.backend || !sessionKey) {
    throw new AppException("VALIDATION_ERROR", "Name the session: hostId, backend, and sessionId (native) or tmuxId (tmux).", 400);
  }
  // Any case names the host, and its key (`session:<host>/...`) is text: one spelling, the stored one.
  return { hostId: input.hostId.toLowerCase(), backend: input.backend, sessionKey };
}

/**
 * Work claims (`docs/CLAIMS.md`): what sessions say they are working on. A signal, not a
 * lock: nothing here refuses, merges or stops any work.
 *
 * ⚠ THE OWN-SESSION RULE IS A CONVENTION FOR API AND MCP CALLERS, NOT A SECURITY BOUNDARY.
 * Anybody in the organization can name any of its sessions, so "only its own session changes
 * or releases a claim" stops mistakes, not a determined member. What makes it accountable is
 * that every change is audited. Forcing a release is for administrators.
 */
export const claimsHttpPlugin: AppPlugin = (context) => {
  const pdmux = context.services.resolve(PDMUX);

  return new Elysia({ name: "pdmux.claims.http" })
    .onBeforeHandle(() => pdmux.database.assertReady())
    .onBeforeHandle(refuseUnstorableInput)
    .get("/claims", async ({ request }) => {
      const session = await sessionFor(pdmux, request);
      const organizationId = resolveScopeId(session);
      // `seen`: what pdmux found in the hosts' reports, apart from the claims (docs/CLAIMS.md §9).
      return { claims: await pdmux.claims.list(organizationId), seen: await pdmux.claims.seen(organizationId, { gitContent: readsHostContent(session) }) };
    })
    .put("/claims", async ({ request, body }) => {
      const session = await sessionFor(pdmux, request);
      const input = dto(ClaimSetDto, body);
      const owner = claimSessionOf(input);
      return audit(pdmux, request, session, "claim.set",
        () => pdmux.claims.set(resolveScopeId(session), owner, {
          repo: input.repo,
          issue: input.issue ?? null,
          branch: input.branch ?? null,
          paths: input.paths ?? [],
          stage: input.stage,
          ...(input.ttlSec !== undefined ? { ttlSec: input.ttlSec } : {}),
        }),
        (result) => ({ type: "claim", id: result.claim.id, metadata: claimAuditMetadata(result.claim, { hostId: owner.hostId, created: result.created }) }));
    })
    .post("/claims/check", async ({ request, body }) => {
      const session = await sessionFor(pdmux, request);
      const input = dto(ClaimCheckDto, body);
      const asking = input.backend ? claimSessionOf(input) : null;
      return { overlaps: await pdmux.claims.check(resolveScopeId(session), { repo: input.repo, paths: input.paths ?? [], asking }) };
    })
    .post("/claims/:claimId/release", async ({ request, params, body }) => {
      const session = await sessionFor(pdmux, request);
      const input = dto(ClaimReleaseDto, body);
      const scope = resolveScopeId(session);
      if (input.force) {
        if (input.hostId !== undefined || input.backend !== undefined || input.sessionId !== undefined || input.tmuxId !== undefined) {
          throw new AppException("VALIDATION_ERROR", "A forced release names no session.", 400);
        }
        // ⚠ AN ADMINISTRATOR'S CALL, AND AUDITED AS ONE: it takes away somebody else's signal.
        assertCanManageFleet(session);
        const claim = await audit(pdmux, request, session, "claim.release.force",
          () => pdmux.claims.release(scope, params.claimId, { force: true }),
          (released) => ({ type: "claim", id: released.id, metadata: claimAuditMetadata(released, { hostId: released.owner.hostId }) }));
        return { released: true, claimId: claim.id };
      }
      const owner = claimSessionOf(input);
      const claim = await audit(pdmux, request, session, "claim.release",
        () => pdmux.claims.release(scope, params.claimId, { owner }),
        (released) => ({ type: "claim", id: released.id, metadata: claimAuditMetadata(released, { hostId: owner.hostId }) }));
      return { released: true, claimId: claim.id };
    });
};
