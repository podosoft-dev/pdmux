import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from "typeorm";
import { WELL_FORMED_TEXT } from "../common/text-cut";
import type { VmProviderConfig, VmProviderKind } from "./vm-provider";

/**
 * A fleet's connection to a VM platform.
 *
 * Several per scope, unlike `integration_connections` (one per provider per scope): one
 * organization may run a cluster and standalone hosts, each its own API endpoint.
 */
@Entity("vm_providers")
@Index("IDX_vm_providers_scope_name", ["organizationId", "name"], { unique: true })
export class VmProvider {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Column({ type: "varchar", length: 128 })
  organizationId!: string;

  @Column({ type: "varchar", length: 32 })
  kind!: VmProviderKind;

  @Column({ type: "varchar", length: 64 })
  name!: string;

  @Column({ type: "jsonb" })
  config!: VmProviderConfig;

  /** Envelope-encrypted credential. It is never returned from an API view. */
  @Column({ type: "text" })
  secret!: string;

  /**
   * `settingsKey` of what a signed-in fleet administrator confirmed. ⚠ NOT A FLAG: whoever writes one of those settings
   * later has unconfirmed them, in whatever way and order the writes come. Empty: nobody did, as on every older row.
   */
  @Column({ type: "varchar", length: 64, nullable: true })
  confirmedSettings!: string | null;

  @Column({ type: "timestamptz", nullable: true })
  lastTestedAt!: Date | null;

  @Column({ type: "varchar", length: 64, nullable: true, transformer: WELL_FORMED_TEXT })
  lastErrorCode!: string | null;

  /** One API replica reconciles a provider at a time; this is its lease. */
  @Column({ type: "timestamptz", nullable: true })
  reconcileLeaseUntil!: Date | null;

  @CreateDateColumn({ type: "timestamptz" })
  createdAt!: Date;

  @UpdateDateColumn({ type: "timestamptz" })
  updatedAt!: Date;
}
