import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from "typeorm";

import { Host } from "../hosts/host.entity";

/**
 * A session a person allowed automated input into.
 *
 * ⚠ PER SESSION, AND OFF UNTIL SOMEBODY TURNS IT ON. pdmux's rule is that it never
 * types into a terminal; `dispatch` is the one exception, and this row is what makes
 * it an exception a person chose rather than a default. A tmux session is keyed by its
 * id (`$3`) and a native one by its UUID, so a rename keeps the choice and a new
 * session with an old name does not inherit it. A tmux id is reused by the next tmux
 * server, so a tmux row ends with the first heartbeat that does not report its session
 * (`SessionDispatchService.noteHeartbeat`).
 */
@Entity("session_automations")
@Index(["hostId", "backend", "sessionKey"], { unique: true })
export class SessionAutomation {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Column({ type: "varchar", length: 128 })
  organizationId!: string;

  @Column({ type: "uuid" })
  hostId!: string;

  @ManyToOne(() => Host, { onDelete: "CASCADE" })
  @JoinColumn({ name: "hostId" })
  host?: Host;

  @Column({ type: "varchar", length: 8 })
  backend!: "native" | "tmux";

  /** The native session's UUID, or the tmux session's id. */
  @Column({ type: "varchar", length: 64 })
  sessionKey!: string;

  @Column({ type: "varchar", length: 128 })
  enabledById!: string;

  @Column({ type: "varchar", length: 255 })
  enabledByName!: string;

  /**
   * Whether a note that waits in this session may wake it (`notes/note-wake.ts`). ⚠ OFF UNTIL A PERSON TURNS IT ON:
   * other sessions can then make this one work.
   */
  @Column({ type: "boolean", default: false })
  wakeOnNotes!: boolean;

  @CreateDateColumn({ type: "timestamptz" })
  createdAt!: Date;
}
