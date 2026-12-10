import type { AiProgramSpec } from "@pdmux/core";
import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from "typeorm";

/**
 * An AI CLI an organization defined: a profile the server sends its agents beside the
 * built-in ones, under the same id when it replaces one. `AddAiPrograms1792640000000`.
 */
@Entity("ai_programs")
@Index("IDX_ai_programs_organization_program", ["organizationId", "programId"], { unique: true })
export class AiProgram {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Column({ type: "varchar", length: 128 })
  organizationId!: string;

  /** The profile id (`spec.id`), kept as a column for the unique index. */
  @Column({ type: "varchar", length: 32 })
  programId!: string;

  @Column({ type: "jsonb" })
  spec!: AiProgramSpec;

  @CreateDateColumn({ type: "timestamptz" })
  createdAt!: Date;

  @UpdateDateColumn({ type: "timestamptz" })
  updatedAt!: Date;
}
