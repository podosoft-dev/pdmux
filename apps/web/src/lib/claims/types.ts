/**
 * Work claims as `GET /api/claims` returns them (`apps/api/src/claims/claims.service.ts`,
 * `docs/CLAIMS.md`). A claim is what a session says it is working on: a signal, never a lock.
 */
import type { ClaimPatternPair, ClaimStage } from "@pdmux/core";

export interface ClaimOwnerView {
  hostId: string | null;
  /** The host's name now; null for a host this scope no longer has. */
  hostLabel: string | null;
  backend: "native" | "tmux" | null;
  sessionId: string | null;
  tmuxId: string | null;
  runId: string | null;
  /** The session's name. */
  name: string;
}

export interface ClaimOverlapView {
  claimId: string;
  repo: string;
  issue: string | null;
  branch: string | null;
  stage: ClaimStage;
  owner: ClaimOwnerView;
  /** `mine` is the listed claim's pattern, `theirs` the other claim's. */
  pairs: ClaimPatternPair[];
  truncated: boolean;
}

export interface ClaimListItem {
  id: string;
  repo: string;
  issue: string | null;
  branch: string | null;
  paths: string[];
  stage: ClaimStage;
  revision: number;
  owner: ClaimOwnerView;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  overlaps: ClaimOverlapView[];
}
