import { Check, Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn, type Relation, UpdateDateColumn } from "typeorm";
import { WELL_FORMED_TEXT } from "../common/text-cut";
import { Host } from "../hosts/host.entity";

/**
 * A value a scope keeps for its hosts. `AddHostCredentials1797402200000`.
 *
 * ⚠ `secret` SEALS THE ROW'S ID AND SCOPE WITH THE VALUE (`credential-seal.ts`), so the ids are made by the
 * service before the first insert, and a ciphertext copied to another row does not open there.
 */
@Entity("host_credentials")
@Index("IDX_host_credentials_organization_name", ["organizationId", "name"], { unique: true })
export class HostCredential {
  @PrimaryColumn({ type: "uuid", primaryKeyConstraintName: "PK_host_credentials" })
  id!: string;

  @Column({ type: "varchar", length: 128 })
  organizationId!: string;

  @Column({ type: "varchar", length: 48 })
  name!: string;

  /** `env`, `file` or `login`. */
  @Column({ type: "varchar", length: 16 })
  kind!: string;

  /** The variable's name, the path below the home folder (empty: the agent's own folder), or the sign-in method. */
  @Column({ type: "varchar", length: 255 })
  target!: string;

  @Column({ type: "boolean", default: false })
  replaceExisting!: boolean;

  @Column({ type: "text" })
  secret!: string;

  /** Changes with the value. ⚠ NOT A COUNTER: a restored database would count the same numbers again for other values. */
  @Column({ type: "uuid" })
  revision!: string;

  /** Better Auth's `user.id`. */
  @Column({ type: "text", nullable: true })
  createdBy!: string | null;

  @CreateDateColumn({ type: "timestamptz" })
  createdAt!: Date;

  @UpdateDateColumn({ type: "timestamptz" })
  updatedAt!: Date;
}

/** Where a credential goes: exactly one of a tag and a host. */
@Entity("host_credential_targets")
@Check("CHK_host_credential_targets_one", `("tag" IS NULL) <> ("hostId" IS NULL)`)
@Index("IDX_host_credential_targets_tag", ["credentialId", "tag"], { unique: true })
@Index("IDX_host_credential_targets_host", ["credentialId", "hostId"], { unique: true })
export class HostCredentialTargetRow {
  @PrimaryColumn({ type: "uuid", primaryKeyConstraintName: "PK_host_credential_targets" })
  id!: string;

  @Column({ type: "uuid" })
  credentialId!: string;

  @ManyToOne(() => HostCredential, { onDelete: "CASCADE" })
  @JoinColumn({ name: "credentialId", foreignKeyConstraintName: "FK_host_credential_targets_credential" })
  credential?: Relation<HostCredential>;

  @Column({ type: "varchar", length: 32, nullable: true })
  tag!: string | null;

  @Column({ type: "uuid", nullable: true })
  hostId!: string | null;

  @ManyToOne(() => Host, { onDelete: "CASCADE", nullable: true })
  @JoinColumn({ name: "hostId", foreignKeyConstraintName: "FK_host_credential_targets_host" })
  host?: Relation<Host> | null;
}

/**
 * How one credential stands on one host. The row outlives the credential until the host confirms the removal.
 *
 * ⚠ `tries` OF AT LEAST 1 MEANS SOMETHING WAS SENT. Whoever delivers raises it before sending; the service
 * drops an unwanted row only when nothing was ever sent, and never sets it back to 0. Of a sign-in it is 0 again once
 * the CLI has refused the value: then there is nothing to sign out of.
 */
@Entity("host_credential_states")
export class HostCredentialStateRow {
  @PrimaryColumn({ type: "uuid", primaryKeyConstraintName: "PK_host_credential_states" })
  hostId!: string;

  @PrimaryColumn({ type: "uuid", primaryKeyConstraintName: "PK_host_credential_states" })
  credentialId!: string;

  @ManyToOne(() => Host, { onDelete: "CASCADE" })
  @JoinColumn({ name: "hostId", foreignKeyConstraintName: "FK_host_credential_states_host" })
  host?: Relation<Host>;

  @Column({ type: "varchar", length: 48 })
  credentialName!: string;

  /**
   * The credential's, kept here too: how it is taken away depends on both, also once the credential is deleted. Both are
   * empty of one that this server knows from the host alone.
   */
  @Column({ type: "varchar", length: 16 })
  kind!: string;

  @Column({ type: "varchar", length: 255 })
  target!: string;

  @Column({ type: "boolean", default: true })
  wanted!: boolean;

  @Column({ type: "uuid", nullable: true })
  wantedRevision!: string | null;

  /** What the host last confirmed. */
  @Column({ type: "uuid", nullable: true })
  appliedRevision!: string | null;

  /** Those sent since then, joined by spaces: the host may have any of them, for an answer can be lost. */
  @Column({ type: "text", default: "" })
  sentRevisions!: string;

  /**
   * What the host says it has and this server never gave it. ⚠ WHILE A ROW OF A HOST HAS ONE, THE HOST IS SENT NOTHING:
   * the database is probably an older copy. A person who sends again accepts it (`HostCredentialsService.apply`).
   */
  @Column({ type: "uuid", nullable: true })
  unknownRevision!: string | null;

  /** One of ours, or what the host's agent said of a delivery. */
  @Column({ type: "varchar", length: 32, transformer: WELL_FORMED_TEXT })
  state!: string;

  @Column({ type: "varchar", length: 64, nullable: true, transformer: WELL_FORMED_TEXT })
  code!: string | null;

  @Column({ type: "int", default: 0 })
  tries!: number;

  @Column({ type: "timestamptz", default: () => "now()" })
  changedAt!: Date;
}
