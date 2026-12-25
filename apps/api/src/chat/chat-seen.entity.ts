import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn } from "typeorm";

import { Host } from "../hosts/host.entity";

/**
 * How far a person has looked at one session's messages (notes and AI chat), the same on every device. ⚠ NOT THE
 * SESSION'S `readAt`: a session reading its notes moves nothing here, and looking here marks nothing read.
 *
 * ⚠ A MARK IS OF ONE SESSION, NOT OF AN ID: tmux gives an id again, so a mark has the session's `instance`
 * (`instanceOf`). Notes and answers have their own times, since a list can show one and not the other.
 */
@Entity("chat_seen")
@Index("IDX_chat_seen_host", ["hostId"])
export class ChatSeen {
  @PrimaryColumn({ type: "varchar", length: 128 })
  userId!: string;

  @PrimaryColumn({ type: "uuid" })
  hostId!: string;

  @ManyToOne(() => Host, { onDelete: "CASCADE" })
  @JoinColumn({ name: "hostId", foreignKeyConstraintName: "FK_chat_seen_host" })
  host?: Host;

  @PrimaryColumn({ type: "varchar", length: 8 })
  backend!: "native" | "tmux";

  @PrimaryColumn({ type: "varchar", length: 64 })
  sessionKey!: string;

  @PrimaryColumn({ type: "bigint", transformer: { to: (value: unknown) => value, from: (value: string | number) => Number(value) } })
  instance!: number;

  @Column({ type: "timestamptz", nullable: true })
  notesAt!: Date | null;

  @Column({ type: "timestamptz", nullable: true })
  answersAt!: Date | null;
}

/** The `instance` of every native session, and of a tmux session's message that has no creation time. */
export const NO_INSTANCE = 0;

/**
 * Which session of its id a message is of.
 *
 * ⚠ A NATIVE ID IS GIVEN TO NO OTHER SESSION: all there is of one id is one session, although its AI chats have a
 * creation time, its notes have none, and a restart of its machine gives it another.
 *
 * A tmux id is used again, and the creation time tells its sessions apart. Where notes were kept without one (an older
 * agent), a running and an ended session of one id share the mark of the unknown time: looking at either marks the
 * notes without a time of both.
 */
export function instanceOf(backend: "native" | "tmux", createdAt: number | null | undefined): number {
  return backend === "native" ? NO_INSTANCE : createdAt ?? NO_INSTANCE;
}

/** `instanceOf` of two columns. */
export function instanceSql(backend: string, createdAt: string): string {
  return `CASE WHEN ${backend} = 'native' THEN ${NO_INSTANCE} ELSE COALESCE(${createdAt}, ${NO_INSTANCE}) END`;
}

/**
 * The moment from which a person's messages of an organization are counted, so that what was there before their first
 * look is not all new. "Seen all" moves it forward.
 */
@Entity("chat_seen_since")
export class ChatSeenSince {
  @PrimaryColumn({ type: "varchar", length: 128 })
  userId!: string;

  @PrimaryColumn({ type: "varchar", length: 128 })
  organizationId!: string;

  @Column({ type: "timestamptz" })
  notesSince!: Date;

  @Column({ type: "timestamptz" })
  answersSince!: Date;
}
