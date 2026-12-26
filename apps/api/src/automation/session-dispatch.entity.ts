import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryColumn, UpdateDateColumn } from "typeorm";

import type { DispatchKey, FolderTrustDeclare, FolderTrustWhy, MuxActivity } from "@pdmux/protocol";
import { Host } from "../hosts/host.entity";
import { WELL_FORMED_JSON, WELL_FORMED_TEXT } from "../common/text-cut";

export type DispatchStatus = "queued" | "sent" | "done" | "refused" | "failed" | "needs-attention" | "expired";

/** What a dispatch sends; only a queued one still holds its text. */
export interface DispatchRequest {
  /** The agent connection (`since`) and the conversation a chat's input is for. A message that waits (`inlet`) outlives a connection and names none. */
  conversationGuard?: { since?: number; id?: string };
  /**
   * `send`: a person's message in a conversation, given to the AI CLI by its own means and held here until it takes it
   * (`inlet.ts`). Kept only for that (`inletKept`): never a note's wake, never a workflow's step.
   */
  inlet?: boolean;
  /** With `inlet`: in which scope and through which key its writer asked, to judge their access again when it goes out. Never sent. */
  as?: { scope: string; keyId?: string };
  /** With `inlet`: the id its writer's client gave the send, so that one whose answer was lost is found again. Never sent. */
  requestId?: string;
  /**
   * With `inlet`: it is typed, and not given to the CLI by its own means. Set where the CLI had no such way when the message
   * was written, then by each try (`OutgoingGo.typed`).
   */
  typed?: boolean;
  /**
   * With `inlet`: it left its chat. The record has it, its writer took it back or cleared it, or its time is up. Set by the
   * service, never by a caller. While the row is `sent` its text is still there: the CLI reported these words, and the agent
   * can still answer that it handed nothing over, so that they were somebody else's.
   */
  cleared?: boolean;
  /**
   * With `cleared`: the id of the record's own message that is this one, where that is certain. The answer that comes after
   * it says that its turn ended (`ConversationOutgoing`). Never sent, and never taken from a caller.
   */
  recordedAs?: string;
  expectedProfile?: string;
  expectedCliId?: string;
  text?: string;
  submit?: boolean;
  program?: string;
  model?: string;
  effort?: string;
  permissionMode?: "default" | "acceptEdits" | "plan" | "bypass" | "planBypass" | "auto" | "cli";
  cwd?: string;
  timeoutMs?: number;
  /** `keys`: what to press, in order, before `text`. */
  keys?: DispatchKey[];
  /** `keys`: the id of the ask this answer is for; the agent presses nothing once another is open (`ASK_CHANGED`). */
  askId?: string;
  /** `keys`: what an AI's answer means; the agent finds the rows by their words (`dispatch` `answer`). */
  answer?: { act: "allow" | "refuse" | "choose" | "own" | "approve" | "revise"; label?: string; approve?: "manual" | "auto" | "acceptEdits" | "bypass"; resultFile?: string };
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
  /**
   * `start`: judge both of those questions as a start with both consents would, and press
   * nothing (a dry run's start). Kept under the same condition; sent in place of both.
   */
  judgeStartQuestions?: boolean;
  /**
   * `start`: the engine's own note, never sent: the folder the step named had a part that
   * filled in empty (`~/work/{{ inputs.x }}` with no `x` names `~/work`), so the start did not
   * consent to trusting it. Kept under the same condition.
   */
  folderTrustHeld?: boolean;
  /**
   * `start`: the service's own note, never sent and never taken from a caller: the host's agent
   * was older than `AGENT_FLOOR.folderLookBelow` when the start was sent, so it was sent none
   * of the consents nor the judge-only field (`SessionDispatchService`).
   */
  startConsentWithheld?: boolean;
  /** `interrupt`: only a turn under way gets the key; a CLI that asks something answers `NOT_READY`. An agent before 0.1.51 ignores it. */
  busyOnly?: boolean;
  /** A person signed in through the browser answered the CLI's question with these keys (`answerAskIdOf`): for the step of the run holding the lease, never sent to the agent. */
  personAnswer?: boolean;
  /** `send`: a person asked the session to read its notes (`isNoteNudge`): judged again when the row goes out, never sent to the agent. */
  noteNudge?: boolean;
  /**
   * When the session this is meant for was created, in epoch seconds by the host's clock (`same-session.ts`). The service sets it
   * when the request is made (`SessionDispatchService.submit`), never the caller's body; the agent types only into that session.
   */
  sessionCreatedAt?: number;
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
 * One exception: a chat message (`request.inlet`) keeps it past its outcome, until the
 * conversation's record has the message, its writer clears it or its time is up
 * (`conversations/outgoing.ts`). ⚠ `request.cleared` TAKES IT OUT OF THE CHAT, not the missing text: a server that
 * predates these messages ends them like any row and wipes the text, and their writer still has to see that.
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

  /**
   * Why a `start` left its folder-trust question to a person, the words this server knows
   * (`settings`, `hooks`, `mcp`): what the question named and what the agent found in the
   * folder. Null when it did not, for any other dispatch, and on older rows.
   */
  @Column({ type: "jsonb", nullable: true })
  folderTrustDeclares!: FolderTrustDeclare[] | null;

  /**
   * The folder a `start` judged for that question, every link resolved, as its agent reported it
   * (`folderTrustFolder`): when it pressed accept, and when it left the question to a person or
   * only judged it. Null for an agent older than the field, for any other dispatch, and on older
   * rows: nothing is then said about which folder was trusted.
   */
  @Column({ type: "varchar", length: 1024, nullable: true, transformer: WELL_FORMED_TEXT })
  folderTrustFolder!: string | null;

  /**
   * Why a `start` left that question to a person when the declares words do not say it: a word
   * from `FOLDER_TRUST_WHY`, or `other` for a word this server does not know. Null otherwise.
   */
  @Column({ type: "varchar", length: 32, nullable: true })
  folderTrustWhy!: FolderTrustWhy | "other" | null;

  /** A dry run's `start` saw the CLI's bypass warning a start with the consent would have accepted. */
  @Column({ type: "boolean", default: false })
  bypassWarningWouldAccept!: boolean;

  @Column({ type: "varchar", length: 8 })
  via!: "web" | "mcp" | "flow" | "note";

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
