import type { AgentDownstream, AgentLocalRequest, AgentLocalResult } from "@pdmux/protocol";

import { AppException } from "../common/app-exception";
import { ProductLogger } from "../logging/product-logger";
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
export type LocalAnswer = Pick<AgentLocalResult, "code" | "message" | "claimSet" | "claimCheck" | "claimRelease" | "grantCheck">;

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

/** The session a request names, as `ClaimSessionRef.sessionKey` keys it; null when the shape does not hold one. */
export function localSessionKey(session: AgentLocalRequest["session"]): string | null {
  if (session.backend === "tmux") return session.tmuxId ?? null;
  return session.sessionId ?? null;
}

export class AgentLocalService {
  private readonly logger = new ProductLogger(AgentLocalService.name);
  private readonly operations = new Map<string, LocalOperation>();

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
    if (!this.budget.allow(hostId, this.now())) {
      return reply({ code: "LOCAL_RATE_LIMITED", message: `A host may ask at most ${LOCAL_REQUESTS_PER_WINDOW} local questions a minute; wait and ask again.` });
    }
    const operation = this.operations.get(request.op);
    if (!operation) return reply({ code: "LOCAL_OP_UNSUPPORTED", message: `This server does not answer "${request.op}".` });
    const sessionKey = localSessionKey(request.session);
    if (!sessionKey) return reply({ code: "LOCAL_REQUEST_INVALID", message: "The request names no session." });
    try {
      const host = await this.hosts.getById(hostId);
      if (!host) return reply({ code: "HOST_NOT_FOUND", message: "Host not found" });
      const caller: LocalCaller = { hostId, hostLabel: host.label, organizationId: host.organizationId, backend: request.session.backend, sessionKey };
      return reply(await operation(caller, request));
    } catch (error) {
      if (error instanceof AppException) return reply({ code: error.code, message: error.message });
      this.logger.warn(`Local request failed host=${hostId} op=${request.op}: ${String(error)}`);
      return reply({ code: "LOCAL_FAILED", message: "The server could not answer; try again." });
    }
  }
}
