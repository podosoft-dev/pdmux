import { JOB_CHECK_MAX, type AgentJobStart, type AgentJobState, type ExecOutput } from "@pdmux/protocol";

import { ProductLogger } from "../logging/product-logger";
import type { AgentRegistryService } from "./agent-registry.service";

/** Whoever keeps jobs of its own beside the recorded ones: each answers whether the frame was for one of them. */
export interface JobKeeper {
  takeState(hostId: string, job: AgentJobState): boolean;
  takeOutput(hostId: string, output: ExecOutput): boolean;
}

/**
 * Job frames, out to an agent and back (`docs/CONTRACTS.md` C6-9). Nothing is kept here: a job outlives this process, so who
 * waits for it is in the database (`workflows/agent-run-jobs.ts`).
 */
export class AgentJobsService {
  private readonly logger = new ProductLogger(AgentJobsService.name);
  private listener: ((hostId: string, job: AgentJobState) => Promise<void>) | null = null;

  private keeper: JobKeeper | null = null;

  constructor(private readonly registry: Pick<AgentRegistryService, "isWelcomed" | "commandAbility" | "sendToHost" | "onHostConnect">) {}

  /** Set once at start-up by whoever records the jobs. */
  onState(listener: (hostId: string, job: AgentJobState) => Promise<void>): void {
    this.listener = listener;
  }

  /** ⚠ ASKED BEFORE THE LISTENER, which stops every job it does not know. */
  keptBy(keeper: JobKeeper): void {
    this.keeper = keeper;
  }

  /** A host's agent was welcomed, and what it can do is known. */
  onReady(listener: (hostId: string) => Promise<void>): () => void {
    return this.registry.onHostConnect((hostId) => {
      if (this.ability(hostId) === "away") return;
      void listener(hostId).catch((error: unknown) => this.logger.warn(`Ask for jobs failed host=${hostId}: ${String(error)}`));
    });
  }

  /** Whether the host takes jobs now. `away`: no agent is connected, or it has not yet said what it can do. */
  ability(hostId: string): "jobs" | "none" | "away" {
    const ability = this.registry.isWelcomed(hostId) ? this.registry.commandAbility(hostId) : null;
    if (!ability) return "away";
    return ability.jobs ? "jobs" : "none";
  }

  streams(hostId: string): boolean {
    return this.registry.commandAbility(hostId)?.execOutput === true;
  }

  /** ⚠ NOTHING OF THE JOB IS LOGGED: its standard input is a prompt. */
  start(hostId: string, job: AgentJobStart): boolean {
    return this.ability(hostId) === "jobs" && this.registry.sendToHost(hostId, { type: "jobStart", job });
  }

  stop(hostId: string, jobId: string): boolean {
    return this.ability(hostId) === "jobs" && this.registry.sendToHost(hostId, { type: "jobStop", jobId });
  }

  check(hostId: string, jobIds: readonly string[]): void {
    if (this.ability(hostId) !== "jobs") return;
    for (let from = 0; from < jobIds.length; from += JOB_CHECK_MAX) {
      this.registry.sendToHost(hostId, { type: "jobCheck", jobIds: jobIds.slice(from, from + JOB_CHECK_MAX) });
    }
  }

  /** One `jobState` of a host. */
  async take(hostId: string, job: AgentJobState): Promise<void> {
    if (this.keeper?.takeState(hostId, job)) return;
    await this.listener?.(hostId, job);
  }

  /** What a job printed, when it is one that `keptBy` was told of. */
  takeOutput(hostId: string, output: ExecOutput): boolean {
    return this.keeper?.takeOutput(hostId, output) ?? false;
  }
}
