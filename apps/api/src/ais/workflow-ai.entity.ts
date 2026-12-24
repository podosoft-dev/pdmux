import type { AiKind, AiListSpec, AiSpec } from "@pdmux/core";
import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from "typeorm";

/**
 * An AI a scope named for its workflows (a program with its model and effort), or a list of them in the order they are tried
 * (`workflow-ais.ts` of `@pdmux/core`). One table for both, so that a step's one name means one thing. `AddWorkflowAis1797402300000`.
 */
@Entity("workflow_ais")
@Index("IDX_workflow_ais_organization_key", ["organizationId", "key"], { unique: true })
export class WorkflowAi {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Column({ type: "varchar", length: 128 })
  organizationId!: string;

  /** What a step names it by. It never changes. */
  @Column({ type: "varchar", length: 48 })
  key!: string;

  @Column({ type: "varchar", length: 64 })
  label!: string;

  @Column({ type: "varchar", length: 8 })
  kind!: AiKind;

  @Column({ type: "boolean", default: true })
  enabled!: boolean;

  @Column({ type: "jsonb" })
  spec!: AiSpec | AiListSpec;

  /** Goes up by one with every change; a write names the one it read. */
  @Column({ type: "integer", default: 1 })
  revision!: number;

  /** Who changed it last: a user's id. */
  @Column({ type: "varchar", length: 128, nullable: true })
  updatedBy!: string | null;

  @CreateDateColumn({ type: "timestamptz" })
  createdAt!: Date;

  @UpdateDateColumn({ type: "timestamptz" })
  updatedAt!: Date;
}
