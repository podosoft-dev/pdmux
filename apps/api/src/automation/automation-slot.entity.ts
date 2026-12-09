import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from "typeorm";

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
 * them. `intervenedAt` records a person typing into it meanwhile.
 */
@Entity("automation_slots")
@Index(["resource"], { unique: true })
@Index(["hostId"])
export class AutomationSlot {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  /** `session:<hostId>/<backend>/<key>` or `host:<hostId>:ai-start`. */
  @Column({ type: "varchar", length: 160 })
  resource!: string;

  @Column({ type: "varchar", length: 128 })
  organizationId!: string;

  @Column({ type: "uuid" })
  hostId!: string;

  @Column({ type: "varchar", length: 8 })
  kind!: "dispatch" | "lease";

  /** The dispatch id, or the lease's own id. */
  @Column({ type: "uuid" })
  holderId!: string;

  /** Who holds a lease: a user id, or an MCP key's id. */
  @Column({ type: "varchar", length: 128, nullable: true })
  ownerId!: string | null;

  @Column({ type: "timestamptz" })
  expiresAt!: Date;

  @Column({ type: "timestamptz", nullable: true })
  intervenedAt!: Date | null;

  @CreateDateColumn({ type: "timestamptz" })
  createdAt!: Date;
}
