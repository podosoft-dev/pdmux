import type { AiCliCheck, AiCliId } from "@pdmux/core";
import { Check, Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn, type Relation, UpdateDateColumn } from "typeorm";
import { WELL_FORMED_TEXT } from "../common/text-cut";
import { Host } from "../hosts/host.entity";
import type { AiCliFile } from "./ai-cli-recipes";

/** The one version of an AI CLI a scope wants on its hosts. `AddCliInstalls1797402400000`. */
@Entity("ai_cli_installs")
@Index("IDX_ai_cli_installs_organization_program", ["organizationId", "programId"], { unique: true })
export class AiCliInstall {
  @PrimaryColumn({ type: "uuid", primaryKeyConstraintName: "PK_ai_cli_installs" })
  id!: string;

  @Column({ type: "varchar", length: 128 })
  organizationId!: string;

  @Column({ type: "varchar", length: 32 })
  programId!: AiCliId;

  @Column({ type: "varchar", length: 32 })
  version!: string;

  /** ⚠ PINNED WHEN THE VERSION WAS SAVED and never looked up again: a file the vendor changes later fails on the host. */
  @Column({ type: "jsonb" })
  files!: AiCliFile[];

  @Column({ type: "varchar", length: 16 })
  checkedBy!: AiCliCheck;

  /** Changes with the version. Not a counter, for the reason `HostCredential.revision` is none. */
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

/** Where an install goes: exactly one of a tag and a host. */
@Entity("ai_cli_install_targets")
@Check("CHK_ai_cli_install_targets_one", `("tag" IS NULL) <> ("hostId" IS NULL)`)
@Index("IDX_ai_cli_install_targets_tag", ["installId", "tag"], { unique: true })
@Index("IDX_ai_cli_install_targets_host", ["installId", "hostId"], { unique: true })
export class AiCliInstallTargetRow {
  @PrimaryColumn({ type: "uuid", primaryKeyConstraintName: "PK_ai_cli_install_targets" })
  id!: string;

  @Column({ type: "uuid" })
  installId!: string;

  @ManyToOne(() => AiCliInstall, { onDelete: "CASCADE" })
  @JoinColumn({ name: "installId", foreignKeyConstraintName: "FK_ai_cli_install_targets_install" })
  install?: Relation<AiCliInstall>;

  @Column({ type: "varchar", length: 32, nullable: true })
  tag!: string | null;

  @Column({ type: "uuid", nullable: true })
  hostId!: string | null;

  @ManyToOne(() => Host, { onDelete: "CASCADE", nullable: true })
  @JoinColumn({ name: "hostId", foreignKeyConstraintName: "FK_ai_cli_install_targets_host" })
  host?: Relation<Host> | null;
}

/** How one AI CLI stands on one host. The row outlives the install until the host confirms the removal. */
@Entity("ai_cli_install_states")
export class AiCliInstallStateRow {
  @PrimaryColumn({ type: "uuid", primaryKeyConstraintName: "PK_ai_cli_install_states" })
  hostId!: string;

  @PrimaryColumn({ type: "varchar", length: 32, primaryKeyConstraintName: "PK_ai_cli_install_states" })
  programId!: AiCliId;

  @ManyToOne(() => Host, { onDelete: "CASCADE" })
  @JoinColumn({ name: "hostId", foreignKeyConstraintName: "FK_ai_cli_install_states_host" })
  host?: Relation<Host>;

  /** Null: the host is to remove it. */
  @Column({ type: "uuid", nullable: true })
  wantedRevision!: string | null;

  /** The version the host last said it uses. */
  @Column({ type: "varchar", length: 32, nullable: true })
  appliedVersion!: string | null;

  /** One of ours, or what the host's agent said. */
  @Column({ type: "varchar", length: 32, transformer: WELL_FORMED_TEXT })
  state!: string;

  @Column({ type: "varchar", length: 64, nullable: true, transformer: WELL_FORMED_TEXT })
  code!: string | null;

  /** How often the host began to fetch the wanted revision, or said that it failed. Kept over a connection, so that one that drops does not start over. */
  @Column({ type: "int", default: 0 })
  tries!: number;

  /** Processes that still run an earlier version, as the host last said. */
  @Column({ type: "int", nullable: true })
  inUse!: number | null;

  @Column({ type: "timestamptz", default: () => "now()" })
  changedAt!: Date;
}
