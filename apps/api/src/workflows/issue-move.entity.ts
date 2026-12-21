import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from "typeorm";
import type { GiveBackEnd } from "@pdmux/core";
import { WELL_FORMED_TEXT } from "../common/text-cut";
import { Workflow } from "./workflow.entity";

export interface IssueClaim {
  from: string;
  to: string;
  connection: string;
  assigneeBefore: string | null;
  assigneeAfter: string | null;
  giveBack: GiveBackEnd[];
  nodeId: string;
  moveId: string;
}

/** A run may be pruned long before the issue is forgotten. Only the workflow owns these rows. */
@Entity("workflow_issue_moves")
@Index("IDX_workflow_issue_moves_issue", ["workflowId", "subjectKey", "createdAt"])
export class WorkflowIssueMove {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Column({ type: "uuid" })
  workflowId!: string;

  @ManyToOne(() => Workflow, { onDelete: "CASCADE" })
  @JoinColumn({ name: "workflowId" })
  workflow?: Workflow;

  @Column({ type: "varchar", length: 128 })
  organizationId!: string;

  @Column({ type: "varchar", length: 200, transformer: WELL_FORMED_TEXT })
  subjectKey!: string;

  @Column({ type: "uuid", nullable: true })
  runId!: string | null;

  @Column({ type: "uuid", nullable: true })
  stepId!: string | null;

  @Column({ type: "varchar", length: 16 })
  kind!: "claim" | "move" | "give-back" | "seen";

  @Column({ type: "varchar", length: 32, nullable: true })
  fromStage!: string | null;

  @Column({ type: "varchar", length: 32, nullable: true })
  toStage!: string | null;

  @Column({ type: "varchar", length: 200, nullable: true, transformer: WELL_FORMED_TEXT })
  assigneeBefore!: string | null;

  @Column({ type: "varchar", length: 200, nullable: true, transformer: WELL_FORMED_TEXT })
  assigneeAfter!: string | null;

  @Column({ type: "varchar", length: 16 })
  status!: "sending" | "done" | "refused" | "left";

  @Column({ type: "varchar", length: 64, nullable: true })
  code!: string | null;

  @Column({ type: "timestamptz" })
  createdAt!: Date;

  @Column({ type: "timestamptz", nullable: true })
  endedAt!: Date | null;
}
