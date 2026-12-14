import type { ClaimView } from "./claims.service";

/**
 * What the audit trail keeps of a claim: the repository, the issue key, the stage and how
 * many patterns. ⚠ NEVER THE PATTERNS: the trail is read by people who need to know that a
 * claim changed, not what somebody was about to touch.
 */
export function claimAuditMetadata(claim: Pick<ClaimView, "repo" | "issue" | "stage" | "paths">): Record<string, unknown> {
  return { repo: claim.repo, issue: claim.issue, stage: claim.stage, patterns: claim.paths.length };
}
