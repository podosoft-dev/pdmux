import { ProductLogger } from "../logging/product-logger";
import { randomUUID } from "node:crypto";

import { agentExecSchema, type ExecContext, type ExecResult } from "@pdmux/protocol";

import { AppException } from "../common/app-exception";
import { HostsService } from "../hosts/hosts.service";
import { AgentRegistryService } from "./agent-registry.service";
import { LiveOutputs } from "./live-output";

/**
 * One command, out to an agent and back.
 *
 * The socket is a stream of independent frames, so a request/response shape has
 * to be built on top of it: this keeps a promise per `commandId` and settles it
 * when the matching `execResult` arrives. That is the same pairing `agentUpdate`
 * and `updateStatus` already use — the difference is that a caller is BLOCKED on
 * this one, which is why every failure path below settles rather than returns.
 */

/** Slightly past the agent's own ceiling, so its answer wins the race. */
const SERVER_GRACE_MS = 5_000;

/** Where an answer goes that no caller in this process waits for: the server started again while the command ran. */
export type UnclaimedExec = (hostId: string, result: ExecResult) => Promise<unknown>;

interface Pending {
  hostId: string;
  resolve: (result: ExecResult) => void;
  timer: NodeJS.Timeout;
}

export class AgentExecService {
  private readonly logger = new ProductLogger(AgentExecService.name);
  private readonly pending = new Map<string, Pending>();
  private unclaimed: UnclaimedExec | null = null;
  /** What the commands that were asked for it print while they run. */
  readonly live = new LiveOutputs();

  constructor(
    private readonly registry: AgentRegistryService,
    private readonly hosts: HostsService,
  ) {}

  /** Set once at start-up by whoever records commands that outlive this process (the workflow engine). */
  onUnclaimed(listener: UnclaimedExec): void {
    this.unclaimed = listener;
  }

  /**
   * Called from the ingest path when an `execResult` arrives, with the host whose agent sent it.
   *
   * An id we are not waiting for is not an error: it is what a retry after a timeout looks like.
   * ⚠ IT IS ALSO WHAT A RESTART LOOKS LIKE. The waiters live in this process, so a command that was
   * running when the server started again comes back to nobody here. It is offered to `onUnclaimed`,
   * which knows by the command's id whether a recorded step still waits for it.
   * ⚠ ONLY THE HOST THE COMMAND WAS SENT TO ANSWERS IT. Another host that names its id is ignored,
   * and the caller goes on waiting.
   */
  settle(result: ExecResult, hostId?: string): void {
    const waiter = this.pending.get(result.commandId);
    if (!waiter) {
      if (hostId) this.live.forget(hostId, result.commandId);
      if (hostId && this.unclaimed) {
        void this.unclaimed(hostId, result).catch((error: unknown) => this.logger.warn(`Record unclaimed command result failed id=${result.commandId}: ${String(error)}`));
      }
      return;
    }
    if (waiter.hostId !== hostId) return;
    this.pending.delete(result.commandId);
    clearTimeout(waiter.timer);
    waiter.resolve(result);
  }

  async run(
    organizationId: string,
    hostId: string,
    input: { command: string; args?: string[]; cwd?: string; timeoutMs?: number; stdin?: string; context?: ExecContext; commandId?: string; liveFor?: string },
  ): Promise<ExecResult> {
    // Through the scope gate, so this cannot reach a host outside the key's scope.
    const host = await this.hosts.get(organizationId, hostId);
    if (!host.enabled) throw new AppException("HOST_DISABLED", "This host is disabled", 409);

    // ⚠ READ THE CAPABILITY, DO NOT ASSUME IT. An agent built before the exec
    // frame ignores it silently, and the caller would wait out the timeout for an
    // answer that was never coming. Refusing immediately, with a code, is the
    // difference between "update your agent" and "pdmux is broken".
    if (!host.capabilities?.includes("exec")) {
      // The row is written from the hello: without one there is nothing to be too old for.
      if (!this.registry.isReady(hostId)) throw new AppException("HOST_OFFLINE", "This host's agent is not connected", 409);
      throw new AppException(
        "HOST_EXEC_UNSUPPORTED",
        "This host's agent is too old to run commands. Update it from the dashboard.",
        409,
      );
    }

    // The caller's own id when it records the command, so an answer after a restart still finds what sent it.
    const commandId = input.commandId ?? randomUUID();
    const timeoutMs = input.timeoutMs ?? 30_000;
    // ⚠ ASKED ONLY OF AN AGENT THAT SAID IT KNOWS THE REQUEST, and only for a step (`liveFor`) a person can follow.
    const stream = input.liveFor !== undefined && this.registry.commandAbility(hostId)?.execOutput === true;
    const frame = {
      type: "exec" as const,
      exec: {
        commandId,
        command: input.command,
        args: input.args ?? [],
        cwd: input.cwd ?? null,
        timeoutMs,
        // ⚠ NEVER LOGGED, here or below: it can carry a prompt.
        ...(input.stdin !== undefined ? { stdin: input.stdin } : {}),
        // The workflow run the command is for; a command asked for by a person or an MCP key has none.
        ...(input.context ? { context: input.context } : {}),
        ...(stream ? { stream } : {}),
      },
    };

    // ⚠ AN AGENT DROPS A COMMAND THE CONTRACT DOES NOT ALLOW AND SAYS NOTHING, and the caller would wait out the whole time for an
    // answer that was never coming. Said at once, by the name of what does not fit and never by its value.
    const fits = agentExecSchema.safeParse(frame.exec);
    if (!fits.success) {
      const where = fits.error.issues[0]?.path.join(".") ?? "";
      throw new AppException("EXEC_INVALID", `The command does not fit what a host takes${where ? ` (${where})` : ""}, so it was not sent`, 400);
    }

    const answered = new Promise<ExecResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(commandId);
        // The agent bounds the command itself; reaching here means the agent went
        // away mid-run. Reported as a timeout rather than a hang.
        resolve({
          commandId,
          exitCode: -1,
          stdout: "",
          stderr: "",
          truncated: false,
          timedOut: true,
          code: "AGENT_SILENT",
          message: "The agent did not answer before the deadline",
        });
      }, timeoutMs + SERVER_GRACE_MS);
      this.pending.set(commandId, { hostId, resolve, timer });
    });

    if (input.liveFor !== undefined) this.live.begin(commandId, hostId, input.liveFor, stream);
    if (!this.registry.sendToHost(hostId, frame)) {
      this.live.forget(hostId, commandId);
      const waiter = this.pending.get(commandId);
      if (waiter) {
        clearTimeout(waiter.timer);
        this.pending.delete(commandId);
      }
      throw new AppException("HOST_OFFLINE", "This host's agent is not connected", 409);
    }

    this.logger.log(`Dispatched command to host ${hostId}: ${input.command}`);
    return answered.finally(() => this.live.forget(hostId, commandId));
  }
}
