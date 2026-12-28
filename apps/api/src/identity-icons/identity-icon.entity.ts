import { Column, Entity, PrimaryColumn, UpdateDateColumn } from "typeorm";

export const ICON_THEMES = ["light", "dark"] as const;
/** `light` is the general picture: a dark screen uses it too when there is no `dark` one. */
export type IconTheme = (typeof ICON_THEMES)[number];

/**
 * A picture a server administrator put in place of one the product draws (`REPLACEABLE_ICON_KEYS`). The whole server's,
 * one row for each key and theme. `AddIdentityIcons1797403100000`.
 */
@Entity("identity_icons")
export class IdentityIcon {
  @PrimaryColumn({ type: "varchar", length: 64 })
  key!: string;

  @PrimaryColumn({ type: "varchar", length: 8 })
  theme!: IconTheme;

  /** Names this picture in its address, so that a new picture is never answered from a cache. */
  @Column({ type: "uuid" })
  imageId!: string;

  /** Clean PNG in base64. Only the picture route reads it. */
  @Column({ type: "text", select: false })
  image!: string;

  @UpdateDateColumn({ type: "timestamptz" })
  updatedAt!: Date;
}
