import { wellFormedDeep } from "../common/text-cut";
import type { ClaimView } from "./claims.service";

/**
 * What the audit trail keeps of a claim: the repository, the issue key, the stage and how
 * many patterns, then `extra` (the host, the session, the way it came). ⚠ NEVER THE PATTERNS:
 * the trail is read by people who need to know that a claim changed, not what somebody was
 * about to touch.
 *
 * ⚠ WELL FORMED, WHATEVER THE CLAIM HOLDS. Audit entries are written in batches, one INSERT
 * each, and PostgreSQL's `jsonb` refuses half of a character: one claim whose issue held a lone
 * surrogate failed the whole batch, and every other action's entry in it was lost. A server of
 * this release refuses such a claim; a row an older one stored, or a session key from a frame,
 * still passes through here. The rest of an entry is the claim's id, constants, and names that
 * pass the shared cut (`cutText` in `@pdmux/core`), which puts U+FFFD where half a character was.
 */
export function claimAuditMetadata(claim: Pick<ClaimView, "repo" | "issue" | "stage" | "paths">, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return wellFormedDeep({ repo: claim.repo, issue: claim.issue, stage: claim.stage, patterns: claim.paths.length, ...extra });
}
