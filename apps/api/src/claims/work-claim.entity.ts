import type { ClaimStage } from "@pdmux/core";
import { Check, Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, UpdateDateColumn } from "typeorm";

import { AutomationSlot } from "../automation/automation-slot.entity";
import { Host } from "../hosts/host.entity";


/**
 * What one session said it is working on in one repository (`docs/CLAIMS.md`).
 * `AddWorkClaims1792750000000`.
 *
 * ⚠ A SIGNAL, NOT A LOCK. Nothing reads this row to refuse, merge or stop anything; it is
 * shown, compared and announced.
 *
 * ⚠ ONLY NAMES. An issue key, a repository and branch name, path patterns and a stage: no
 * file contents, no diff, no free text. A claim is shown to the whole organization and its
 * overlaps leave the server in notifications.
 *
 * The owner is exactly one of: a session (`hostId`, `backend`, `sessionKey`, the identity
 * automation permissions and leases use), or a workflow run (`runId`, reserved for a later
 * phase; nothing writes it yet). The CHECK constraint holds that rule in the database.
 * `ownerName` is the session's name when the claim was last set, kept for display.
 *
 * A workflow run's `claim.set` writes a session's claim too, and then `leaseSlotId` names the
 * lease the run held: the claim goes with that lease row (`AddClaimLeases1792850000000`).
 */
@Entity("work_claims")
@Check("CHK_work_claims_owner", `("hostId" IS NOT NULL AND "backend" IS NOT NULL AND "sessionKey" IS NOT NULL AND "runId" IS NULL) OR ("hostId" IS NULL AND "backend" IS NULL AND "sessionKey" IS NULL AND "runId" IS NOT NULL)`)
@Check("CHK_work_claims_stage", `"stage" IN ('plan', 'implement', 'review', 'merge')`)
@Index("IDX_work_claims_session_repo", ["hostId", "backend", "sessionKey", "repoKey"], { unique: true })
@Index("IDX_work_claims_run_repo", ["runId", "repoKey"], { unique: true })
@Index("IDX_work_claims_organization_repo", ["organizationId", "repoKey"])
@Index("IDX_work_claims_expires", ["expiresAt"])
@Index("IDX_work_claims_host", ["hostId"])
@Index("IDX_work_claims_lease_slot", ["leaseSlotId"])
export class WorkClaim {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Column({ type: "varchar", length: 128 })
  organizationId!: string;

  @Column({ type: "uuid", nullable: true })
  hostId!: string | null;

  @ManyToOne(() => Host, { onDelete: "CASCADE", nullable: true })
  @JoinColumn({ name: "hostId" })
  host?: Host | null;

  @Column({ type: "varchar", length: 8, nullable: true })
  backend!: "native" | "tmux" | null;

  /** The native session's UUID, or the tmux session's id (`$3`). */
  @Column({ type: "varchar", length: 64, nullable: true })
  sessionKey!: string | null;

  /** Reserved: a workflow run that owns the claim. No foreign key until a phase writes it. */
  @Column({ type: "uuid", nullable: true })
  runId!: string | null;

  /**
   * The lease row a workflow run held when its `claim.set` created this session's claim; null
   * for a claim a person or a tool set. ⚠ THE CLAIM GOES WITH THAT ROW (`ON DELETE CASCADE`), so
   * whichever path ends the lease ends the claim. Only creating the claim sets it: a claim that
   * was there before the run keeps null, and stays when the lease ends.
   */
  @Column({ type: "uuid", nullable: true })
  leaseSlotId!: string | null;

  @ManyToOne(() => AutomationSlot, { onDelete: "CASCADE", nullable: true })
  @JoinColumn({ name: "leaseSlotId" })
  leaseSlot?: AutomationSlot | null;

  @Column({ type: "varchar", length: 255 })
  ownerName!: string;

  /** As the owner wrote it, trimmed. */
  @Column({ type: "varchar", length: 200 })
  repo!: string;

  /** `claimRepoKey(repo)`: what claims are compared and kept unique by. */
  @Column({ type: "varchar", length: 200 })
  repoKey!: string;

  /** At most `CLAIM_LIMITS.issue` characters; widened from 64 by `WidenClaimIssue1792880000000`. */
  @Column({ type: "varchar", length: 200, nullable: true })
  issue!: string | null;

  @Column({ type: "varchar", length: 200, nullable: true })
  branch!: string | null;

  /** Patterns in the claim dialect (`@pdmux/core` `claimPathProblem`); empty is the whole repository. */
  /**
   * ⚠ NOT CLEANED: `jsonb` refuses a lone surrogate, and `claimValue` refuses a pattern with one (or a NUL, an escape, a
   * direction override) with 400 before anything is stored. A cleaned pattern would match files nobody named.
   */
  @Column({ type: "jsonb" })
  paths!: string[];

  @Column({ type: "varchar", length: 16 })
  stage!: ClaimStage;

  /** Goes up when the issue, branch, paths or stage change; a refresh keeps it. */
  @Column({ type: "int", default: 1 })
  revision!: number;

  @CreateDateColumn({ type: "timestamptz" })
  createdAt!: Date;

  @UpdateDateColumn({ type: "timestamptz" })
  updatedAt!: Date;

  @Column({ type: "timestamptz" })
  expiresAt!: Date;

  /**
   * The lifetime it was last set with, in seconds; null is `CLAIM_LIMITS.ttlDefaultSec`. `expiresAt` moves by this
   * much while the session works (`AddClaimLifetime1797400800000`).
   */
  @Column({ type: "int", nullable: true })
  ttlSec!: number | null;
}
