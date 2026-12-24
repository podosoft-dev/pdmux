import { Column, Entity, Index, PrimaryColumn } from "typeorm";

/** Short-lived replay protection shared by all API workers. No prompt or decision content. */
@Entity("conversation_requests")
export class ConversationRequest {
  @PrimaryColumn("varchar", { length: 160 })
  key!: string;

  @Index("conversation_requests_until")
  @Column("bigint")
  until!: number;
}
