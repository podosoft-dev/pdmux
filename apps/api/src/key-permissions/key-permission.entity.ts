import { Column, Entity, Index, PrimaryGeneratedColumn } from "typeorm";

/**
 * One permission a server administrator gave one of their own personal API keys, until `expiresAt` at the latest.
 *
 * A key has at most one row per permission that nobody ended (the partial index). Giving it again ends that row and
 * makes a new one, so the audit log can name which of them let something through. Neither the key nor the person has a
 * foreign key: both tables are the sign-in library's, made by its own migrator. A row whose key is gone does nothing,
 * because the key no longer signs anybody in, and `KeyPermissionsService.sweep` removes it.
 *
 * ⚠ ONE KIND OF ROW GIVES NOTHING: `invitation-sent` is an invitation a key made (`sent-invitations.ts`). It is ended
 * from the start, so nothing that asks for permissions sees it, and no version takes its name for one.
 */
@Entity("api_key_permissions")
@Index("IDX_api_key_permissions_open", ["keyId", "permission"], { unique: true, where: `"endedAt" IS NULL` })
@Index("IDX_api_key_permissions_giver", ["grantedBy"])
export class ApiKeyPermission {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Column({ type: "varchar", length: 128 })
  keyId!: string;

  /** A name of `KEY_PERMISSIONS`, or `invitation-sent`. One this version does not know opens nothing. */
  @Column({ type: "varchar", length: 32 })
  permission!: string;

  /** Who gave it, who is also whose key it is. ⚠ Asked on every call whether they are a server administrator now. */
  @Column({ type: "varchar", length: 128 })
  grantedBy!: string;

  @Column({ type: "timestamptz" })
  grantedAt!: Date;

  /** ⚠ NEVER EMPTY: a permission without an end does not exist. */
  @Column({ type: "timestamptz" })
  expiresAt!: Date;

  /** Taken back, or given again; empty when it simply runs out. */
  @Column({ type: "timestamptz", nullable: true })
  endedAt!: Date | null;

  @Column({ type: "varchar", length: 128, nullable: true })
  endedBy!: string | null;
}
