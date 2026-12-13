import { Column, CreateDateColumn, Entity, Index, PrimaryColumn } from "typeorm";

/**
 * A desktop's server link: the agent token that lets the computer's own agent connect to the
 * host row the desktop shares, while the desktop app itself may be closed.
 *
 * ⚠ NO FOREIGN KEY TO `agent_tokens` OR `hosts`, ON PURPOSE. A token row goes with its host
 * (`onDelete: CASCADE`), and then nothing would remain to tell the link agent that it was
 * revoked rather than never known. The agent removes its own service only on that explicit
 * answer (`DESKTOP_LINK_REVOKED`), so this row keeps the token's hash after the host is gone.
 */
@Entity("desktop_links")
@Index("IDX_desktop_links_host", ["hostId"])
export class DesktopLink {
  /** sha256 hex of the token, as `agent_tokens.tokenHash`. */
  @PrimaryColumn({ type: "varchar", length: 64 }) tokenHash!: string;
  @Column({ type: "uuid" }) tokenId!: string;
  @Column({ type: "uuid" }) hostId!: string;
  @Column({ type: "varchar", length: 256 }) scopeId!: string;
  @Column({ type: "varchar", length: 128 }) userId!: string;
  @Column({ type: "varchar", length: 128 }) deviceId!: string;
  @Column({ type: "varchar", length: 256 }) recordKey!: string;
  @Column({ type: "timestamptz", nullable: true }) revokedAt!: Date | null;
  @CreateDateColumn({ type: "timestamptz" }) createdAt!: Date;
}

/**
 * A desktop-shared row whose link a fleet manager cut off from the web (a lost or stolen
 * computer). While it exists the row's live link is ended and no new one can be made, so the
 * desktop's next reconcile cannot quietly bring the computer back. It goes with the row.
 */
@Entity("desktop_link_blocks")
export class DesktopLinkBlock {
  @PrimaryColumn({ type: "uuid" }) hostId!: string;
  @Column({ type: "varchar", length: 256 }) scopeId!: string;
  /** Who blocked it, for the record. */
  @Column({ type: "varchar", length: 128 }) userId!: string;
  @CreateDateColumn({ type: "timestamptz" }) createdAt!: Date;
}
