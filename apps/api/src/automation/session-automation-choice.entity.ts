import { Column, CreateDateColumn, Entity, JoinColumn, ManyToOne, PrimaryColumn } from "typeorm";

import { Host } from "../hosts/host.entity";

/**
 * What somebody chose for one session: whether automated input may go into it, and whether a note that waits there may
 * wake it. A switch nobody chose is null and follows the organization's default; a session with no row follows it for
 * both (`session-switches.ts`, the one place that resolves the two).
 *
 * ⚠ AN OFF IS STORED AS MUCH AS AN ON. Automated input is on by default (2026-12-19), so a lost row opens a session
 * somebody closed.
 *
 * A tmux session is keyed by its id (`$3`) and a native one by its UUID, so a rename keeps the choice and a new session
 * with an old name does not inherit it. A tmux id is reused by the next tmux server, so a choice belongs to the session tmux
 * made at `sessionCreatedAt`. An on ends with the first heartbeat that does not report its session
 * (`SessionDispatchService.noteHeartbeat`), and an off once it is sure that the session ended (`off-life.ts`).
 */
@Entity("session_automation_choices")
export class SessionAutomationChoice {
  @PrimaryColumn({ type: "uuid" })
  hostId!: string;

  @ManyToOne(() => Host, { onDelete: "CASCADE" })
  @JoinColumn({ name: "hostId" })
  host?: Host;

  @PrimaryColumn({ type: "varchar", length: 8 })
  backend!: "native" | "tmux";

  /** The native session's UUID, or the tmux session's id. */
  @PrimaryColumn({ type: "varchar", length: 64 })
  sessionKey!: string;

  /**
   * When tmux made the session, in epoch seconds by the host's clock (`same-session.ts`). Null for a native session, and
   * where no report of the host has said it: then the next one that does is taken to be this session's.
   */
  @Column({ type: "bigint", nullable: true, transformer: { to: (value: unknown) => value, from: (value: string | number | null | undefined) => (value == null ? null : Number(value)) } })
  sessionCreatedAt!: number | null;

  @Column({ type: "varchar", length: 128 })
  organizationId!: string;

  @Column({ type: "boolean", nullable: true })
  enabled!: boolean | null;

  /** Whether a key (over the API or MCP) chose `enabled`, not a person. Null where nobody did, and where it is not known. */
  @Column({ type: "boolean", nullable: true })
  enabledByKey!: boolean | null;

  @Column({ type: "boolean", nullable: true })
  wakeOnNotes!: boolean | null;

  /** As `enabledByKey`, for `wakeOnNotes`. */
  @Column({ type: "boolean", nullable: true })
  wakeOnNotesByKey!: boolean | null;

  /** Who changed either switch last, and when. The audit trail has every change. */
  @Column({ type: "varchar", length: 128 })
  decidedById!: string;

  @Column({ type: "varchar", length: 255 })
  decidedByName!: string;

  @Column({ type: "timestamptz" })
  decidedAt!: Date;

  @CreateDateColumn({ type: "timestamptz" })
  createdAt!: Date;
}
