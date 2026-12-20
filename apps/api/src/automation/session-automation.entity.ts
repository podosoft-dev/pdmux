import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from "typeorm";

import { Host } from "../hosts/host.entity";

/**
 * The sessions 0.27.0 and older let automated input into: a row was the permission.
 *
 * ⚠ NOTHING READS IT ANY MORE, AND NOTHING ADDS A ROW. What a session may take is `session_automation_choices` and the
 * organization's default (`session-switches.ts`). The table stays for a server that goes back to 0.27.0 without
 * reverting the migration, which reads a row as "allowed". So rows are still taken away (a session switched off, a
 * wake switched off, a tmux session that ended), and after going back a session has at most what that version had
 * allowed. A later version can drop the table once nobody goes back that far.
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

  /** Whether 0.27.0 wakes the session for a note. */
  @Column({ type: "boolean", default: false })
  wakeOnNotes!: boolean;

  @CreateDateColumn({ type: "timestamptz" })
  createdAt!: Date;
}
