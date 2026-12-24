import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from "typeorm";
import { WELL_FORMED_JSON } from "../common/text-cut";
import type { InterventionBasis } from "./intervention";
import { EPOCH_SECONDS } from "./same-session";

/** Who holds a slot: a session dispatch, a lease, a workflow step, or a job a step started (`workflows/agent-run-jobs.ts`). */
export type SlotKind = "dispatch" | "lease" | "flow" | "job";

/**
 * Permissions a person's approval attached to a workflow run's lease (`grants`).
 *
 * ⚠ BOUND TO THE HOLDER, NOT TO THE ROW. They count only while the row's `holderId` is the
 * one they were attached for, so a lease that passes to another holder passes without them.
 */
export interface LeaseGrants {
  holderId: string;
  /** The run that held the lease when its approval was decided. */
  runId: string;
  names: string[];
  /** Who decided each approval that attached some of them, first first. */
  by: Array<{ id: string; name: string }>;
}

/**
 * One holder of one resource: a session's input, a host's AI start.
 *
 * ⚠ ORDER AND LOAD LIVE HERE, NOT IN THE QUEUE. The queue carries work durably and
 * retries it; whether a step may run now is a conditional write on this table, taken
 * all-or-nothing in one transaction, so a step that needs a session and its host's
 * start slot never holds one while waiting for the other. A unique resource makes
 * every slot capacity one, which is what each M1 resource is.
 *
 * A lease is a slot with a long expiry and a person or token behind it: a caller that
 * holds a session across several dispatches, so nothing else's input lands between
 * them. `intervenedAt` records a person typing into it meanwhile, and `acknowledgedAt` the
 * typing its holder saw and went on from.
 */
@Entity("automation_slots")
@Index(["resource"], { unique: true })
@Index(["hostId"])
export class AutomationSlot {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  /**
   * `session:<hostId>/<backend>/<key>`, `lease:…`, `host:<hostId>:ai-start`, or a
   * workflow step's `host:<hostId>:exec#<n>` and `account:<provider>/<label>`, the label in lower case (`accountResource`).
   * Of an AI chosen by name, `ai:<id>#<n>` and `ai-rest:<id>/<hostId>/<why>`.
   */
  @Column({ type: "varchar", length: 160 })
  resource!: string;

  @Column({ type: "varchar", length: 128 })
  organizationId!: string;

  @Column({ type: "uuid" })
  hostId!: string;

  @Column({ type: "varchar", length: 8 })
  kind!: SlotKind;

  /** The dispatch id, the lease's own id, or the workflow step's (an account slot: its lease's). One step can hold a `flow` and a `job` row. */
  @Column({ type: "uuid" })
  holderId!: string;

  /**
   * Only on a lease: when the session it holds was created, in epoch seconds by the host's clock (`same-session.ts`). ⚠ THE
   * LEASE IS THAT SESSION'S: the key alone can name a new one after a restart of tmux or of the machine. Null where no
   * report of the host has said it; then the next one that does is taken to be this session's.
   */
  @Column(EPOCH_SECONDS)
  sessionCreatedAt!: number | null;

  /** Who holds a lease: a user id, or an MCP key's id. */
  @Column({ type: "varchar", length: 128, nullable: true })
  ownerId!: string | null;

  @Column({ type: "timestamptz" })
  expiresAt!: Date;

  /** The latest typing that stopped the lease taking dispatches; null when none stands. */
  @Column({ type: "timestamptz", nullable: true })
  intervenedAt!: Date | null;

  /**
   * What that typing was, as the agent said (`intervention.ts`): keys through a pdmux
   * viewer, or a prompt submitted in the CLI. Null while none stands, and when the agent
   * was too old to say.
   */
  @Column({ type: "jsonb", nullable: true, transformer: WELL_FORMED_JSON })
  intervenedBy!: InterventionBasis | null;

  /**
   * The typing (`humanInputAt`, whole seconds) the holder saw and acknowledged: a workflow
   * that took its wait's `intervened` branch. Only typing after it intervenes again.
   */
  @Column({ type: "timestamptz", nullable: true })
  acknowledgedAt!: Date | null;

  /**
   * Only on a lease a workflow run took: that run. The chip on the session's head is read from it
   * (the run's subject, else its workflow's name), so it exists exactly as long as this row.
   */
  @Column({ type: "uuid", nullable: true })
  runId!: string | null;

  /**
   * Only on a lease a workflow run took: the tags its `session.tag` set, already cut and cleaned.
   * ⚠ THEY END WITH THE ROW, in the statement that deletes it; nothing removes them step by step.
   * The text can come from an issue, so it is never logged or audited (counts only).
   */
  @Column({ type: "jsonb", nullable: true })
  runTags!: string[] | null;

  /** Only on a lease: what a person's approval granted it. Nothing but `AutomationSlots.attachGrants` writes it. */
  @Column({ type: "jsonb", nullable: true, transformer: WELL_FORMED_JSON })
  grants!: LeaseGrants | null;

  @CreateDateColumn({ type: "timestamptz" })
  createdAt!: Date;
}
