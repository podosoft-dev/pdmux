import type { AgentDownstream, AgentLocalRequest, AgentLocalResult } from "@pdmux/protocol";

import { AppException } from "../common/app-exception";
import { ProductLogger } from "../logging/product-logger";
import { sessionIdOf } from "../terminal/session-id";
import { HostBudget } from "./host-budget";

/**
 * Questions a session on a host asks through its agent's local endpoint
 * (`pdmux-agent claim …`): one `local` frame in, one `localResult` frame out.
 *
 * ⚠ THE SESSION IS THE AGENT'S FINDING. The agent reads the calling process from its
 * socket and walks up to the session that runs it; the frame names that session, and
 * the connection it arrived on names the host. Nothing here takes a host id from the
 * frame, so a request can only ever act as a session of the host whose token opened the
 * connection. Whether that session exists is the operation's question (the claims service
 * reads the host's last heartbeat).
 *
 * ⚠ EVERY REQUEST IS ANSWERED. The agent is waiting with a deadline, and an operation
 * this server does not know is answered `LOCAL_OP_UNSUPPORTED` rather than left to time
 * out; only a server older than the frame stays silent.
 */

/** Who is asking: a session on a host, as the agent found it. */
export interface LocalCaller {
  hostId: string;
  hostLabel: string;
  organizationId: string;
  backend: "native" | "tmux";
  /** The native session's UUID or the tmux session id (`$3`). */
  sessionKey: string;
}

/** An operation's answer, without the request id and operation the service adds. */
export type LocalAnswer = Pick<AgentLocalResult, "code" | "message" | "claimSet" | "claimCheck" | "claimRelease" | "grantCheck" | "noteList" | "noteAck" | "noteSend" | "noteTargets" | "noteSent" | "conversation">;

export type LocalOperation = (caller: LocalCaller, request: AgentLocalRequest) => Promise<LocalAnswer>;

export interface LocalHosts {
  getById(hostId: string): Promise<{ id: string; label: string; organizationId: string } | null>;
}

/**
 * Local requests one host may make in a window. A person typing commands makes a few a
 * minute; a script in a loop is what this stops, and it is separate from every budget a
 * person's browser spends.
 */
export const LOCAL_REQUESTS_PER_WINDOW = 60;
export const LOCAL_WINDOW_MS = 60_000;

/**
 * A count of a session's unread notes (`noteList` with `limit: 0`), which the Claude Code hook
 * asks on its events, has a budget of its own: per session, and per host for all its sessions.
 *
 * ⚠ IT NEVER SPENDS THE HOST'S SHARED BUDGET. That budget also answers `claim check` and
 * `lease can`, which can gate a push; drawn from it, enough busy sessions on one host made them
 * answer `LOCAL_RATE_LIMITED`. Over these budgets the count is refused, and the hook tells the
 * last count it knew, or nothing. What became of the notes a `noteSent` names is asked by a
 * command that waits (`note wait --read`), over and over like the count, and spends the same.
 */
export const NOTE_COUNTS_PER_SESSION_WINDOW = 6;
export const NOTE_COUNTS_PER_HOST_WINDOW = 120;

/**
 * What else an AI CLI asks by itself has budgets of its own too, per session and per host: several
 * sessions that notes wake at the same moment read and acknowledge together, and a turn of a chat
 * is reported in up to four requests.
 *
 * ⚠ A REFUSED ONE IS LOST, NOT LATE. A refused `conversationAppend` is a turn the chat never
 * shows, and an AI CLI that was refused its notes goes on without them. The agent tries a message
 * again for twenty seconds, which is shorter than the window. So a session's share is a turn a
 * second, more than a person and an AI can say, and a host's is five such sessions.
 */
export const NOTE_READS_PER_SESSION_WINDOW = 20;
export const NOTE_READS_PER_HOST_WINDOW = 120;
export const CHAT_REPORTS_PER_SESSION_WINDOW = 240;
export const CHAT_REPORTS_PER_HOST_WINDOW = 1200;

/** What some operations spend instead of the host's shared budget. */
class OwnBudget {
  private readonly sessions: HostBudget;
  private readonly hosts: HostBudget;

  constructor(
    private readonly what: string,
    private readonly perSession: number,
    private readonly perHost: number,
  ) {
    this.sessions = new HostBudget(perSession, LOCAL_WINDOW_MS);
    this.hosts = new HostBudget(perHost, LOCAL_WINDOW_MS);
  }

  /** Why the request is over it, or null. */
  refusal(hostId: string, session: string, now: number): string | null {
    if (this.sessions.allow(session, now) && this.hosts.allow(hostId, now)) return null;
    return `A session may ask ${this.what} at most ${this.perSession} times a minute, and a host ${this.perHost} times; wait and ask again.`;
  }
}

/** The session a request names, as `ClaimSessionRef.sessionKey` keys it; null when the shape does not hold one. */
export function localSessionKey(session: AgentLocalRequest["session"]): string | null {
  if (session.backend === "tmux") return session.tmuxId ?? null;
  return session.sessionId === undefined ? null : sessionIdOf(session.sessionId);
}

export class AgentLocalService {
  private readonly logger = new ProductLogger(AgentLocalService.name);
  private readonly operations = new Map<string, LocalOperation>();
  private readonly noteReads = new OwnBudget("for its notes", NOTE_READS_PER_SESSION_WINDOW, NOTE_READS_PER_HOST_WINDOW);
  private readonly chatReports = new OwnBudget("to keep its chat", CHAT_REPORTS_PER_SESSION_WINDOW, CHAT_REPORTS_PER_HOST_WINDOW);
  private readonly own = new Map([
    ["noteList", this.noteReads],
    ["noteAck", this.noteReads],
    ["conversationProbe", this.chatReports],
    ["conversationAppend", this.chatReports],
  ]);
  private readonly sessionCounts = new HostBudget(NOTE_COUNTS_PER_SESSION_WINDOW, LOCAL_WINDOW_MS);
  private readonly hostCounts = new HostBudget(NOTE_COUNTS_PER_HOST_WINDOW, LOCAL_WINDOW_MS);

  constructor(
    private readonly hosts: LocalHosts,
    private readonly send: (hostId: string, frame: AgentDownstream) => boolean,
    private readonly budget: HostBudget = new HostBudget(LOCAL_REQUESTS_PER_WINDOW, LOCAL_WINDOW_MS),
    private readonly now: () => number = Date.now,
  ) {}

  /** Adds an operation. One name, one handler: a second registration is a wiring mistake. */
  register(op: string, operation: LocalOperation): void {
    if (this.operations.has(op)) throw new Error(`The local operation ${op} is registered twice`);
    this.operations.set(op, operation);
  }

  /** Answers the request to the host it came from, and returns the answer. */
  async handle(hostId: string, request: AgentLocalRequest): Promise<AgentLocalResult> {
    const result = await this.answer(hostId, request);
    this.send(hostId, { type: "localResult", result });
    return result;
  }

  private async answer(hostId: string, request: AgentLocalRequest): Promise<AgentLocalResult> {
    const reply = (answer: LocalAnswer): AgentLocalResult => ({ ...answer, message: answer.message.slice(0, 512), requestId: request.requestId, op: request.op });
    const sessionKey = localSessionKey(request.session);
    const now = this.now();
    const counts = request.op === "noteList" && request.noteList?.limit === 0;
    const session = `${hostId}|${request.session.backend}|${sessionKey ?? ""}`;
    const own = this.own.get(request.op);
    if (counts || (request.op === "noteSent" && request.noteSent?.ids !== undefined)) {
      if (!this.sessionCounts.allow(session, now) || !this.hostCounts.allow(hostId, now)) {
        return reply({ code: "LOCAL_RATE_LIMITED", message: `A session may ask ${counts ? "for its note count" : "what became of its notes"} at most ${NOTE_COUNTS_PER_SESSION_WINDOW} times a minute, and a host at most ${NOTE_COUNTS_PER_HOST_WINDOW}; wait and ask again.` });
      }
    } else if (own) {
      const refusal = own.refusal(hostId, session, now);
      if (refusal) return reply({ code: "LOCAL_RATE_LIMITED", message: refusal });
    } else if (!this.budget.allow(hostId, now)) {
      return reply({ code: "LOCAL_RATE_LIMITED", message: `A host may ask at most ${LOCAL_REQUESTS_PER_WINDOW} local questions a minute; wait and ask again.` });
    }
    const operation = this.operations.get(request.op);
    if (!operation) return reply({ code: "LOCAL_OP_UNSUPPORTED", message: `This server does not answer "${request.op}".` });
    if (!sessionKey) return reply({ code: "LOCAL_REQUEST_INVALID", message: "The request names no session." });
    try {
      const host = await this.hosts.getById(hostId);
      if (!host) return reply({ code: "HOST_NOT_FOUND", message: "Host not found" });
      const caller: LocalCaller = { hostId, hostLabel: host.label, organizationId: host.organizationId, backend: request.session.backend, sessionKey };
      return reply(await operation(caller, request));
    } catch (error) {
      if (error instanceof AppException) return reply({ code: error.code, message: error.message });
      this.logger.warn(`Local request failed host=${hostId} op=${request.op}: ${error instanceof Error ? error.name : "unknown"}`);
      return reply({ code: "LOCAL_FAILED", message: "The server could not answer; try again." });
    }
  }
}
