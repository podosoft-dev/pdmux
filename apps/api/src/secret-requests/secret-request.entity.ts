import { Column, Entity, Index, PrimaryGeneratedColumn } from "typeorm";

import { WELL_FORMED_JSON, WELL_FORMED_TEXT } from "../common/text-cut";

/**
 * One request of an AI for a secret value that a person enters (docs/CONTRACTS.md C12). `AddSecretRequests1797403000000`.
 *
 * ⚠ THE VALUE IS NEVER HERE. It goes from the person's request straight to the place it is for.
 *
 * The table knows no kind: what a kind needs beyond a target and an address is in `settings`. The person and the key have
 * no foreign key, because their tables are the sign-in library's; a request whose key is gone takes no value.
 */
@Entity("secret_requests")
@Index("IDX_secret_requests_open", ["organizationId", "kind", "slot"], { unique: true, where: `"endedAt" IS NULL` })
@Index("IDX_secret_requests_key", ["keyId", "createdAt"])
export class SecretRequest {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  /** The scope the key acts in, an organization or `personal:<userId>`. The value is stored there. */
  @Column({ type: "varchar", length: 128 })
  organizationId!: string;

  /** Whose key asked. ⚠ Nobody else may see or answer the request. */
  @Column({ type: "varchar", length: 128 })
  userId!: string;

  /** `api-key` or `mcp-token`: in which table `keyId` is. */
  @Column({ type: "varchar", length: 16 })
  credential!: string;

  @Column({ type: "varchar", length: 128 })
  keyId!: string;

  @Column({ type: "varchar", length: 128, transformer: WELL_FORMED_TEXT })
  keyName!: string;

  /** One of `SECRET_REQUEST_KINDS`. */
  @Column({ type: "varchar", length: 48 })
  kind!: string;

  /** The place the value is for, as its kind names it. At most one request waits for a place. */
  @Column({ type: "varchar", length: 256, transformer: WELL_FORMED_TEXT })
  slot!: string;

  @Column({ type: "varchar", length: 48 })
  targetType!: string;

  /** Null while the target does not exist: the value makes it. */
  @Column({ type: "varchar", length: 128, nullable: true })
  targetId!: string | null;

  @Column({ type: "varchar", length: 256, transformer: WELL_FORMED_TEXT })
  targetName!: string;

  /** Where the value would go when the AI asked; null when that is a secret itself. */
  @Column({ type: "varchar", length: 2048, nullable: true, transformer: WELL_FORMED_TEXT })
  address!: string | null;

  /** What else the kind was asked for. ⚠ Nothing secret. */
  @Column({ type: "jsonb", transformer: WELL_FORMED_JSON })
  settings!: Record<string, unknown>;

  @Column({ type: "timestamptz" })
  createdAt!: Date;

  @Column({ type: "timestamptz" })
  expiresAt!: Date;

  @Column({ type: "timestamptz", nullable: true })
  endedAt!: Date | null;

  /** With `endedAt`: `stored`, `replaced` or `expired`. Every other state is worked out when somebody asks. */
  @Column({ type: "varchar", length: 16, nullable: true })
  outcome!: string | null;
}
