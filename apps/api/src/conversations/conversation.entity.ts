import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn, PrimaryGeneratedColumn } from "typeorm";
import { WELL_FORMED_TEXT } from "../common/text-cut";
import { EPOCH_SECONDS } from "../automation/same-session";
import { Host } from "../hosts/host.entity";

export type Provider = "claude" | "codex" | "opencode";

@Entity("conversations")
@Index("IDX_conversations_scope", ["organizationId", "updatedAt"])
@Index("IDX_conversations_connected", ["hostId", "backend", "sessionKey"], { unique: true, where: '"disconnectedAt" IS NULL' })
export class Conversation {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Column({ type: "varchar", length: 128 })
  organizationId!: string;

  @Column({ type: "uuid" })
  hostId!: string;

  @ManyToOne(() => Host, { onDelete: "CASCADE" })
  @JoinColumn({ name: "hostId" })
  host!: Host;

  @Column({ type: "varchar", length: 8 })
  backend!: "tmux" | "native";

  @Column({ type: "varchar", length: 64 })
  sessionKey!: string;

  @Column({ ...EPOCH_SECONDS, nullable: false })
  sessionCreatedAt!: number;

  @Column({ type: "varchar", length: 128, transformer: WELL_FORMED_TEXT })
  name!: string;

  @Column({ type: "varchar", length: 16 })
  provider!: Provider;

  @Column({ type: "varchar", length: 128, nullable: true, transformer: WELL_FORMED_TEXT })
  cliId!: string | null;

  @Column({ type: "timestamptz" })
  createdAt!: Date;

  @Column({ type: "timestamptz" })
  updatedAt!: Date;

  @Column({ type: "timestamptz", nullable: true })
  disconnectedAt!: Date | null;
}

@Entity("conversation_messages")
@Index("IDX_conversation_messages_event", ["conversationId", "eventId"], { unique: true })
@Index("IDX_conversation_messages_page", ["conversationId", "sequence"])
@Index("IDX_conversation_messages_time", ["createdAt"])
export class ConversationMessage {
  /** The database orders simultaneous events. Only the random id crosses the wire. */
  @PrimaryGeneratedColumn()
  sequence!: number;

  @Column({ type: "uuid", unique: true })
  id!: string;

  @Column({ type: "uuid" })
  conversationId!: string;

  @ManyToOne(() => Conversation, { onDelete: "CASCADE" })
  @JoinColumn({ name: "conversationId" })
  conversation!: Conversation;

  @Column({ type: "varchar", length: 128, transformer: WELL_FORMED_TEXT })
  eventId!: string;

  @Column({ type: "varchar", length: 16 })
  role!: "user" | "assistant";

  @Column({ type: "text", select: false, transformer: WELL_FORMED_TEXT })
  text!: string;

  @Column({ type: "timestamptz" })
  createdAt!: Date;
}

@Entity("conversation_retention")
export class ConversationRetention {
  @PrimaryColumn({ type: "varchar", length: 128 })
  organizationId!: string;

  @Column({ type: "integer" })
  days!: number;
}
