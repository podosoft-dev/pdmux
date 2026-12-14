import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn, UpdateDateColumn } from "typeorm";

import type { DispatchKey, MuxActivity } from "@pdmux/protocol";
import { Host } from "../hosts/host.entity";
import { WELL_FORMED_JSON } from "../common/text-cut";

export type DispatchStatus = "queued" | "sent" | "done" | "refused" | "failed" | "needs-attention" | "expired";

/** What a dispatch sends; only a queued one still holds its text. */
export interface DispatchRequest {
  text?: string;
  submit?: boolean;
  program?: string;
  model?: string;
  effort?: string;
  permissionMode?: "default" | "acceptEdits" | "plan" | "bypass" | "planBypass";
  cwd?: string;
  timeoutMs?: number;
  /** `keys`: what to press, in order, before `text`. */
  keys?: DispatchKey[];
  /**
   * `start`: accept the CLI's first-time warning about a mode that asks before nothing.
   * Kept only for a workflow's start in such a mode (`SessionDispatchService.submit`).
   */
  acceptBypassWarning?: boolean;
  /**
   * `start`: accept the CLI's question about trusting the folder `cwd` names, under the same
   * condition as `acceptBypassWarning`.
   */
  acceptFolderTrust?: boolean;
  /**
   * `start` or `send`: the agent notes the folder before the first byte, for a later check's
   * rules on what the run changed. Kept only for a workflow's (`noteKept`); the engine sets it
   * on the run's first start or prompt in a session, never in a dry run.
   */
  noteFolder?: boolean;
}

/**
 * One request to type into, start in, or read a session, recorded BEFORE it is sent.
 *
 * ⚠ THE ID IS WRITTEN FIRST SO A LOST ANSWER IS NEVER RESENT. When the agent's result
 * does not arrive (the socket dropped, the process died), nobody can tell whether the
 * text went in; sending it again could submit a prompt twice. The row then becomes
 * `needs-attention` and a person decides.
 *
 * ⚠ THE TEXT LIVES HERE ONLY WHILE IT IS NEEDED. A prompt can carry anything the
 * caller had, so it is wiped the moment the row reaches an outcome; the audit log
 * records its length, never its body, and the queue carries only this row's id.
 */
@Entity("session_dispatches")
@Index(["hostId", "status"])
@Index(["status", "createdAt"])
export class SessionDispatch {
  /** Also the agent frame's `commandId`. */
  @PrimaryColumn({ type: "uuid" })
  id!: string;

  @Column({ type: "varchar", length: 128 })
  organizationId!: string;

  @Column({ type: "uuid" })
  hostId!: string;

  @ManyToOne(() => Host, { onDelete: "CASCADE" })
  @JoinColumn({ name: "hostId" })
  host?: Host;

  @Column({ type: "varchar", length: 8 })
  backend!: "native" | "tmux";

  @Column({ type: "varchar", length: 64 })
  sessionKey!: string;

  @Column({ type: "varchar", length: 16 })
  action!: "send" | "start" | "screen" | "keys" | "interrupt";

  @Column({ type: "varchar", length: 16 })
  status!: DispatchStatus;

  @Column({ type: "jsonb", nullable: true, transformer: WELL_FORMED_JSON })
  request!: DispatchRequest | null;

  @Column({ type: "integer" })
  textBytes!: number;

  @Column({ type: "uuid", nullable: true })
  leaseId!: string | null;

  @Column({ type: "integer" })
  attempts!: number;

  @Column({ type: "varchar", length: 64, nullable: true })
  code!: string | null;

  @Column({ type: "varchar", length: 512, nullable: true })
  message!: string | null;

  @Column({ type: "jsonb", nullable: true, transformer: WELL_FORMED_JSON })
  activity!: MuxActivity | null;

  /** A `screen` dispatch's rows, kept until the row is pruned. */
  @Column({ type: "jsonb", nullable: true, transformer: WELL_FORMED_JSON })
  lines!: string[] | null;

  /** A `start` whose agent pressed accept on the CLI's bypass warning, whatever came after. */
  @Column({ type: "boolean", default: false })
  bypassWarningAccepted!: boolean;

  /** A `start` whose agent pressed accept on the CLI's folder-trust question, whatever came after. */
  @Column({ type: "boolean", default: false })
  folderTrustAccepted!: boolean;

  @Column({ type: "varchar", length: 8 })
  via!: "web" | "mcp" | "flow";

  @Column({ type: "varchar", length: 128 })
  requestedById!: string;

  @Column({ type: "varchar", length: 255 })
  requestedByName!: string;

  @Column({ type: "timestamptz", nullable: true })
  sentAt!: Date | null;

  @Column({ type: "timestamptz", nullable: true })
  finishedAt!: Date | null;

  @CreateDateColumn({ type: "timestamptz" })
  createdAt!: Date;

  @UpdateDateColumn({ type: "timestamptz" })
  updatedAt!: Date;
}
