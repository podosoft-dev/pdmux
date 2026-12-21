import type { NoteKind, NoteSenderKind } from "@pdmux/core";
import { Check, Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn, PrimaryGeneratedColumn } from "typeorm";

import { EPOCH_SECONDS } from "../automation/same-session";
import { WELL_FORMED_TEXT } from "../common/text-cut";
import { Host } from "../hosts/host.entity";

/** Who can mark a note read. */
export type NoteReader = "session" | "person";

/**
 * A note left for a session (`docs/SESSION-NOTES.md`). The session is the target only:
 * a note is read by the program in that session with `pdmux-agent note list`, and by a
 * person on the session's menu.
 *
 * ⚠ `text` IS NEVER LOGGED, AUDITED OR SENT IN A NOTIFICATION. The audit trail keeps who
 * sent a note to whom, its kind and its length; the text stays in this row until the
 * organization's retention is over (`sessionNoteRetentionDays`).
 *
 * ⚠ A ROW OUTLIVES ITS DELIVERY. A session receives a note only while `expiresAt` is ahead;
 * after that the row is there for people alone. `note-lifetime.ts` holds that rule: no query
 * of what a session receives may read this table without it.
 */
@Entity("session_notes")
@Check("CHK_session_notes_sender", `"senderKind" IN ('session', 'run', 'person', 'pdmux')`)
@Check("CHK_session_notes_kind", `"kind" IN ('text', 'overlap')`)
@Check("CHK_session_notes_read_by", `"readBy" IN ('session', 'person')`)
@Index("IDX_session_notes_target", ["hostId", "backend", "sessionKey", "createdAt"])
@Index("IDX_session_notes_sender", ["senderKey", "hostId", "backend", "sessionKey", "createdAt"])
@Index("IDX_session_notes_dedupe", ["hostId", "backend", "sessionKey", "dedupeKey"], { unique: true })
@Index("IDX_session_notes_expires", ["expiresAt"])
@Index("IDX_session_notes_history", ["organizationId", "createdAt"])
@Index("IDX_session_notes_running", ["hostId"], { where: `"sessionEndedAt" IS NULL` })
// On PostgreSQL this one is for `LIKE 'session:<host>/%'` (`varchar_pattern_ops`, which the decorator cannot say: the migration does).
@Index("IDX_session_notes_sender_running", ["senderKey"], { where: `"senderKind" = 'session' AND "senderEndedAt" IS NULL` })
@Index("IDX_session_notes_emptied", ["createdAt"], { where: `"text" = ''` })
@Index("IDX_session_notes_host", ["hostId", "organizationId"])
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

  /** The session's name in its host's last report while it ran. Null on an older row until the next report names it. */
  @Column({ type: "varchar", length: 255, nullable: true, transformer: WELL_FORMED_TEXT })
  sessionName!: string | null;

  /** Creation times are the host's epoch seconds, null when tmux or the agent did not report one. */
  @Column(EPOCH_SECONDS)
  sessionCreatedAt!: number | null;

  /**
   * When the session this note was left for ended, by its host's report. ⚠ A LATER SESSION WITH
   * THE SAME TMUX ID IS ANOTHER SESSION: its own notes are the rows where this is null.
   */
  @Column({ type: "timestamptz", nullable: true })
  sessionEndedAt!: Date | null;

  @Column({ type: "varchar", length: 16 })
  senderKind!: NoteSenderKind;

  /** Who sent it, as the rate limit counts: `session:<host>/<backend>/<key>`, `run:<id>`, `person:<id>`; null for pdmux. */
  @Column({ type: "varchar", length: 160, nullable: true })
  senderKey!: string | null;

  /** The sender's name when it was sent, as the server knows it. */
  @Column({ type: "varchar", length: 255 })
  senderName!: string;

  /** A sending session's own name when it sent this, without the host that `senderName` adds. */
  @Column({ type: "varchar", length: 255, nullable: true, transformer: WELL_FORMED_TEXT })
  senderSessionName!: string | null;

  @Column(EPOCH_SECONDS)
  senderSessionCreatedAt!: number | null;

  /** When the sending session ended, by its host's report. */
  @Column({ type: "timestamptz", nullable: true })
  senderEndedAt!: Date | null;

  /**
   * True while no report of its host has named the sending session: it sent this before one could.
   * ⚠ A REPORT WITHOUT IT SAYS NOTHING THEN, and does not end it (`SessionNotesService.noteHeartbeat`).
   */
  @Column({ type: "boolean", nullable: true })
  senderUnreported!: boolean | null;

  @Column({ type: "varchar", length: 16 })
  kind!: NoteKind;

  /** What the session receives, and what people read unless they have it in their own language below. */
  @Column({ type: "text" })
  text!: string;

  /**
   * pdmux's overlap notice in Korean, for people alone (`note-exchange.ts`): no session receives it.
   * Null on every other note, on a notice left before this was kept, and where it would say more than
   * `text` does (`claimOverlapKorean`). ⚠ WRITTEN AND EMPTIED WITH `text`, never on its own.
   */
  @Column({ type: "text", nullable: true })
  textKo!: string | null;

  /** The overlap note's `claim.overlap` key, so a pair of claims leaves one note per pair of revisions. */
  @Column({ type: "varchar", length: 200, nullable: true })
  dedupeKey!: string | null;

  @CreateDateColumn({ type: "timestamptz" })
  createdAt!: Date;

  @Column({ type: "timestamptz", nullable: true })
  readAt!: Date | null;

  /** Who marked it read: the session itself, or a person for it. Null while unread, and on a note read before this was kept. */
  @Column({ type: "varchar", length: 16, nullable: true, transformer: WELL_FORMED_TEXT })
  readBy!: NoteReader | null;

  /**
   * When pdmux told a person that this note waits (`note-waiting.ts`); null while it did not. Stored, so a note is told
   * once whatever restarts, and written with a condition, so of two API processes one tells it.
   */
  @Column({ type: "timestamptz", nullable: true })
  personToldAt!: Date | null;

  /**
   * Whether this note may wake a session by the organization's default (`note-wake.ts`). ⚠ FALSE IN THE DATABASE, TRUE
   * ON EVERY NOTE THIS PROGRAM WRITES: the notes that waited before sessions were woken by default, and those an older
   * program still writes while the server is replaced, wake nobody then. A session somebody switched on is woken for them.
   */
  @Column({ type: "boolean", default: false })
  wakesByDefault!: boolean;

  /** Until when the session can receive this note (`note-lifetime.ts`). */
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

  @Column(EPOCH_SECONDS)
  sessionCreatedAt!: number | null;

  @Column({ type: "varchar", length: 128 })
  organizationId!: string;

  @CreateDateColumn({ type: "timestamptz" })
  createdAt!: Date;
}
