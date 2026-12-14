import type { NoteKind, NoteSenderKind } from "@pdmux/core";
import { Check, Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn, PrimaryGeneratedColumn } from "typeorm";

import { Host } from "../hosts/host.entity";

/**
 * A note left for a session (`docs/SESSION-NOTES.md`). The session is the target only:
 * a note is read by the program in that session with `pdmux-agent note list`, and by a
 * person on the session's menu.
 *
 * ⚠ `text` IS NEVER LOGGED, AUDITED OR SENT IN A NOTIFICATION. The audit trail keeps who
 * sent a note to whom, its kind and its length; the text stays in this row until the note
 * expires, is pushed out by newer notes, or its session ends.
 */
@Entity("session_notes")
@Check("CHK_session_notes_sender", `"senderKind" IN ('session', 'run', 'person', 'pdmux')`)
@Check("CHK_session_notes_kind", `"kind" IN ('text', 'overlap')`)
@Index("IDX_session_notes_target", ["hostId", "backend", "sessionKey", "createdAt"])
@Index("IDX_session_notes_sender", ["senderKey", "hostId", "backend", "sessionKey", "createdAt"])
@Index("IDX_session_notes_dedupe", ["hostId", "backend", "sessionKey", "dedupeKey"], { unique: true })
@Index("IDX_session_notes_expires", ["expiresAt"])
export class SessionNote {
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

  @Column({ type: "varchar", length: 64 })
  sessionKey!: string;

  @Column({ type: "varchar", length: 16 })
  senderKind!: NoteSenderKind;

  /** Who sent it, as the rate limit counts: `session:<host>/<backend>/<key>`, `run:<id>`, `person:<id>`; null for pdmux. */
  @Column({ type: "varchar", length: 160, nullable: true })
  senderKey!: string | null;

  /** The sender's name when it was sent, as the server knows it. */
  @Column({ type: "varchar", length: 255 })
  senderName!: string;

  @Column({ type: "varchar", length: 16 })
  kind!: NoteKind;

  @Column({ type: "text" })
  text!: string;

  /** The overlap note's `claim.overlap` key, so a pair of claims leaves one note per pair of revisions. */
  @Column({ type: "varchar", length: 200, nullable: true })
  dedupeKey!: string | null;

  @CreateDateColumn({ type: "timestamptz" })
  createdAt!: Date;

  @Column({ type: "timestamptz", nullable: true })
  readAt!: Date | null;

  @Column({ type: "timestamptz" })
  expiresAt!: Date;
}

/** A session a person turned notes off for: a row here refuses every new note to it. */
@Entity("session_note_mutes")
export class SessionNoteMute {
  @PrimaryColumn({ type: "uuid" })
  hostId!: string;

  @ManyToOne(() => Host, { onDelete: "CASCADE" })
  @JoinColumn({ name: "hostId" })
  host?: Host;

  @PrimaryColumn({ type: "varchar", length: 8 })
  backend!: "native" | "tmux";

  @PrimaryColumn({ type: "varchar", length: 64 })
  sessionKey!: string;

  @Column({ type: "varchar", length: 128 })
  organizationId!: string;

  @CreateDateColumn({ type: "timestamptz" })
  createdAt!: Date;
}
