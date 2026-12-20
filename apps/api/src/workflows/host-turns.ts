import type { Repository } from "typeorm";

import type { WorkflowStep } from "./workflow.entity";

/**
 * Which host a `session.pick` with `order: "leastRecent"` tries first: the one its workflow took a session on longest ago.
 *
 * ⚠ AN ORDER, NOT A PERMISSION. It sorts what may be picked (`pickCandidates`) and neither adds to it nor takes from it.
 * Between hosts the turn decides; within one host, and between hosts with the same turn, the order given stays, so what
 * comes first without it still does there.
 */

/** How far back a pick counts; a run is kept no longer either. */
const PICKS_COUNT_MS = 30 * 24 * 60 * 60_000;
/**
 * How many picks are read, the latest first. A host last taken before all of them counts as never taken, and so comes
 * first, where it belongs: every host that was read was taken after it.
 */
export const PICKS_READ = 500;
/** How long a hold counts by itself. Its step is written down a moment after it, and counts from then on. */
const UNWRITTEN_MS = 60_000;

interface OnHost {
  hostId: string;
}

export class HostTurns {
  /**
   * The holds given a moment ago, by lease. Another run that looks in that moment finds the session held and no step that
   * says by whom; without these it would take the next session of the very host that was just taken. Only this process
   * knows them: between two, the order may be off by that moment, never the hold.
   */
  private readonly unwritten = new Map<string, OnHost & { workflowId: string; at: number }>();

  constructor(
    private readonly steps: Repository<WorkflowStep>,
    private readonly now: () => number,
  ) {}

  /** Sorts `candidates` in place: a host the workflow never took first, then the one it took longest ago. */
  async sort(workflowId: string, candidates: OnHost[]): Promise<void> {
    // A pick that waits looks again with every heartbeat: with one host there is no order to ask for.
    if (new Set(candidates.map((candidate) => candidate.hostId)).size < 2) return;
    const taken = await this.lastTaken(workflowId);
    const turn = ({ hostId }: OnHost): number => taken.get(hostId) ?? 0;
    candidates.sort((a, b) => turn(a) - turn(b));
  }

  took(leaseId: string, workflowId: string, hostId: string): void {
    this.forget();
    this.unwritten.set(leaseId, { workflowId, hostId, at: this.now() });
  }

  /** The hold was given back at once: the session was not one to take after all. */
  gaveBack(leaseId: string): void {
    this.unwritten.delete(leaseId);
  }

  /** Drops the holds whose step is long written down, or never will be: its run ended meanwhile. */
  private forget(): void {
    for (const [leaseId, { at }] of this.unwritten) if (this.now() - at > UNWRITTEN_MS) this.unwritten.delete(leaseId);
  }

  /**
   * When the workflow last took a session on each host, by its own picks: not those a continued run carried over from
   * the run before, and not a dry run's, which counts for nothing outside itself.
   */
  private async lastTaken(workflowId: string): Promise<Map<string, number>> {
    const picks = await this.steps.createQueryBuilder("step")
      .innerJoin("step.run", "run")
      .select(["step.id", "step.output", "step.finishedAt"])
      .where("run.workflowId = :workflowId", { workflowId })
      .andWhere(`NOT "run"."dryRun"`)
      .andWhere("step.nodeType = 'session.pick' AND step.status = 'succeeded' AND step.carriedFromRunId IS NULL")
      .andWhere("step.finishedAt > :since", { since: new Date(this.now() - PICKS_COUNT_MS) })
      .orderBy("step.finishedAt", "DESC")
      .limit(PICKS_READ)
      .getMany();
    const taken = new Map<string, number>();
    const note = (hostId: unknown, at: number): void => {
      if (typeof hostId === "string" && at > (taken.get(hostId) ?? 0)) taken.set(hostId, at);
    };
    for (const pick of picks) note(pick.output?.hostId, pick.finishedAt?.getTime() ?? 0);
    this.forget();
    for (const hold of this.unwritten.values()) if (hold.workflowId === workflowId) note(hold.hostId, hold.at);
    return taken;
  }
}

/**
 * Puts the host of `refused` behind the others among the candidates after it. Somebody took a session there this very
 * moment, often another run of the same workflow that read the same order: its other sessions are for when no other host
 * has one.
 */
export function hostLast<T extends OnHost>(candidates: T[], refused: T): void {
  const after = candidates.splice(candidates.indexOf(refused) + 1);
  const there = ({ hostId }: T): boolean => hostId === refused.hostId;
  candidates.push(...after.filter((candidate) => !there(candidate)), ...after.filter(there));
}
