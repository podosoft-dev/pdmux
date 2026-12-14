import { randomUUID } from "node:crypto";

import { sessionCheckSchema, type SessionCheck, type SessionCheckResult } from "@pdmux/protocol";

import { ProductLogger } from "../logging/product-logger";
import { AgentRegistryService } from "./agent-registry.service";

/**
 * One `sessionCheck`, out to an agent and back: a promise per `commandId`, settled when the
 * matching `sessionCheckResult` arrives, as `AgentExecService` does for commands.
 *
 * ⚠ VERDICTS ONLY. The agent answers per rule with passed, a reason code and a count, and
 * this logs only how many rules went and how many passed: the rules carry the author's
 * patterns, and nothing of what the session ran ever comes back to be logged.
 */

/** Slightly past the agent's own ceiling, so its answer wins the race. */
const SERVER_GRACE_MS = 5_000;

interface Pending {
  hostId: string;
  resolve: (result: SessionCheckResult) => void;
  timer: NodeJS.Timeout;
}

export type SessionCheckRequest = Omit<SessionCheck, "commandId">;

/** Why a check never left: the host's agent is not connected. */
export const CHECK_HOST_OFFLINE = "HOST_OFFLINE";

export class AgentCheckService {
  private readonly logger = new ProductLogger(AgentCheckService.name);
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly registry: Pick<AgentRegistryService, "sendToHost">) {}

  /**
   * Called from the ingest path. An id nobody waits for (a retry after a timeout) is dropped,
   * and so is an answer from another host: one agent cannot settle another's check.
   */
  settle(hostId: string, result: SessionCheckResult): void {
    const waiter = this.pending.get(result.commandId);
    if (!waiter || waiter.hostId !== hostId) return;
    this.pending.delete(result.commandId);
    clearTimeout(waiter.timer);
    waiter.resolve(result);
  }

  /**
   * Sends the check and answers with the agent's result, or `AGENT_SILENT` when none came in
   * time. Resolves `{ sent: false, code: HOST_OFFLINE }` when the agent is not connected.
   *
   * ⚠ THE FRAME IS CHECKED AGAINST THE CONTRACT BEFORE IT LEAVES. An agent drops a frame it
   * cannot parse and the step would only time out; a rule the definition let through and the
   * contract does not is this server's bug, and it says so at once.
   */
  async run(hostId: string, request: SessionCheckRequest): Promise<SessionCheckResult & { sent: boolean }> {
    const commandId = randomUUID();
    const parsed = sessionCheckSchema.safeParse({ ...request, commandId });
    if (!parsed.success) {
      return { commandId, code: "CHECK_INVALID", message: "The check does not fit the agent contract", verdicts: [], sent: false };
    }
    const check = parsed.data;
    const answered = new Promise<SessionCheckResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(commandId);
        resolve({ commandId, code: "AGENT_SILENT", message: "The agent did not answer before the deadline", verdicts: [] });
      }, check.timeoutMs + SERVER_GRACE_MS);
      this.pending.set(commandId, { hostId, resolve, timer });
    });
    if (!this.registry.sendToHost(hostId, { type: "sessionCheck", check })) {
      const waiter = this.pending.get(commandId);
      if (waiter) {
        clearTimeout(waiter.timer);
        this.pending.delete(commandId);
      }
      return { commandId, code: CHECK_HOST_OFFLINE, message: "This host's agent is not connected", verdicts: [], sent: false };
    }
    this.logger.log(`Sent session check to host ${hostId}: rules=${check.rules.length}`);
    const result = await answered;
    this.logger.log(`Session check answered host=${hostId} code=${result.code} rules=${result.verdicts.length} passed=${result.verdicts.filter((verdict) => verdict.passed).length}`);
    return { ...result, sent: true };
  }
}
