/**
 * `issue.find` over a list of repositories (`projects`): goes round them from the one after the last it looked at, until one has an
 * issue. One that cannot be read is noted and the next is looked at.
 *
 * ⚠ ONCE AN ISSUE IS BEING TAKEN, NOTHING GOES ON TO THE NEXT REPOSITORY. The run's subject is written before the step's answer, so an
 * error after it is the step's: going on would leave the run holding one issue and working on another. A retry finds the run's own
 * issue again, in its own repository.
 */
import {
  findOnlyLooks, ISSUE_SKIP_LIMITS, ISSUE_SKIP_REASONS, issueProjects, projectOfIssueKey, sameIssueProject,
  type IssueProject, type IssueProjectError, type IssueRepository, type IssueSkipped,
} from "@pdmux/core";
import type { EntityManager } from "typeorm";

import { TrackerFailure, type IssueQuery } from "../issue-trackers";
import type { CommentedIssues } from "./issue-commented";
import { WorkflowRun, WorkflowStep } from "./workflow.entity";

type Output = Record<string, unknown>;
/** One way to look for an issue in one repository; null when it leaves that to the next way. */
export type Look = (query: IssueQuery) => Promise<Output | null>;
type Taken = true | "held" | "subject" | "stale";

/** Left of the step's time after the last call of a walk could have ended, to write the answer down. */
const ANSWER_MS = 5_000;
/** Steps read back for the last place looked at: a find that failed before its first repository says none. */
const STEPS_READ = 10;
/** A second limited repository ends the walk: the limit is the connection's, and more calls only prolong it. */
const LIMITED_MAX = 2;

/** Failures that are the connection's or the node's own: every repository would give the same, so the step says it as it is. */
const NOT_OF_ONE: ReadonlySet<string> = new Set([
  "HTTP_PRIVATE_ADDRESS", "HTTP_METHOD_NOT_ALLOWED", "ISSUE_QUERY_UNSUPPORTED", "ISSUE_LABEL_INVALID", "STAGE_NOT_MAPPED", "ISSUE_ACCOUNT_UNKNOWN",
]);

/** The repository this node looked at last, in a real run of the workflow: the step's own record says it, so nothing else keeps it. */
async function lastLookedAt(manager: EntityManager, workflowId: string, nodeId: string): Promise<string | null> {
  const steps = await manager.getRepository(WorkflowStep).createQueryBuilder("s")
    .select(["s.id", "s.output"])
    .innerJoin(WorkflowRun, "r", "r.id = s.runId")
    // ⚠ A DRY RUN MOVES NOTHING ON, and a step carried into a continued run looked at nothing again.
    .where("r.workflowId = :workflowId AND r.dryRun = :dry AND s.carriedFromRunId IS NULL", { workflowId, dry: false })
    .andWhere("s.nodeId = :nodeId AND s.nodeType = :type AND s.status IN (:...ended)", { nodeId, type: "issue.find", ended: ["succeeded", "failed"] })
    .orderBy("s.finishedAt", "DESC").addOrderBy("s.id", "DESC")
    .limit(STEPS_READ)
    .getMany();
  for (const { output } of steps) if (typeof output?.lastProject === "string") return output.lastProject;
  return null;
}

/** The list from the row after `last`, round to it again; as written when that one is not in it (any more). */
export function roundFrom<T extends { project: string }>(rows: readonly T[], last: string | null): T[] {
  const at = last === null ? -1 : rows.findIndex((row) => sameIssueProject(row.project, last));
  return [...rows.slice(at + 1), ...rows.slice(0, at + 1)];
}

/** What two searches passed over, as one. */
function together(a: IssueSkipped | null, b: IssueSkipped | undefined): IssueSkipped | null {
  if (!a || !b) return a ?? b ?? null;
  const filtered = (a.filtered ?? 0) + (b.filtered ?? 0);
  return {
    total: a.total + b.total,
    reasons: Object.fromEntries(ISSUE_SKIP_REASONS.map((reason) => [reason, a.reasons[reason] + b.reasons[reason]])) as IssueSkipped["reasons"],
    keys: [...a.keys, ...b.keys].slice(0, ISSUE_SKIP_LIMITS.reportedKeys),
    leftOut: a.leftOut + b.leftOut,
    ...(a.boundReached || b.boundReached ? { boundReached: true } : {}),
    ...(filtered > 0 ? { filtered } : {}),
  };
}

export class ProjectWalk {
  /** An issue is being taken, or was. */
  private taking = false;
  /** The step was judged while the tracker answered: what is found now is nobody's. */
  private stale = false;
  private order: IssueProject[] = [];
  /** The run already has its issue, so only that one's repository is looked at. */
  private bound = false;
  private readonly errors: IssueProjectError[] = [];
  private readonly failed = new Set<IssueProject>();
  private readonly read = new Set<IssueProject>();
  /** Whether one of the failures may pass by itself. */
  private retry = false;
  /** Another way of looking follows this one, so a repository without an answer now is not done yet. */
  private mayPass = false;
  /** When the way of looking that is under way has to be over. The last one has all that is left. */
  private lookEndsAt: number;
  private limited = 0;
  private stopped = false;
  private last: IssueProject | null = null;
  private skipped: IssueSkipped | null = null;

  private constructor(private readonly rows: readonly IssueProject[], private readonly config: Record<string, unknown>, readonly deadlineAt: number, private readonly now: () => number) {
    this.lookEndsAt = deadlineAt;
  }

  /** The walk of a node with a list, or null. `stepEndsAt`: when the step is judged; `callMs`: how long one call may take. */
  static of(config: Record<string, unknown>, stepEndsAt: number, callMs: number, now: () => number): ProjectWalk | null {
    const rows = issueProjects(config);
    return rows && new ProjectWalk(rows, config, stepEndsAt - callMs - ANSWER_MS, now);
  }

  /** For `TrackerClock.mayWait`: another repository can be looked at in the time a limit asks for, but an issue taken has no other. */
  readonly mayWait = (): boolean => this.taking;

  /** For `TrackerClock.until`: an issue that is being taken is taken to the end, whatever share of the time its look had. */
  readonly until = (): number => (this.taking ? this.deadlineAt : this.lookEndsAt);

  /** Takes an issue through `take`, and holds the walk where it is from then on unless it was not to be had. */
  async take(take: () => Promise<Taken>): Promise<Taken> {
    this.taking = true;
    const taken = await take();
    this.taking = taken === true;
    this.stale ||= taken === "stale";
    return taken;
  }

  /** Which repositories to look at, and in which order. False when every one is switched off: nothing is asked of the tracker then. */
  async begin(manager: EntityManager, run: Pick<WorkflowRun, "id" | "workflowId">, nodeId: string): Promise<boolean> {
    const about = findOnlyLooks(this.config) ? null : (await manager.getRepository(WorkflowRun).findOne({ where: { id: run.id }, select: { subjectKey: true } }))?.subjectKey;
    if (about) {
      const project = projectOfIssueKey(about);
      const row = this.rows.find((each) => sameIssueProject(each.project, project));
      if (!row) throw new TrackerFailure("ISSUE_PROJECT_NOT_LISTED", `The run is about ${about}, and ${project} is not in this step's list`, "never");
      if (!row.enabled) throw new TrackerFailure("ISSUE_PROJECT_OFF", `The run is about ${about}, and ${row.project} is switched off in this step's list`, "never");
      this.bound = true;
      this.order = [row];
      return true;
    }
    this.order = roundFrom(this.rows, await lastLookedAt(manager, run.workflowId, nodeId)).filter((row) => row.enabled);
    return this.order.length > 0;
  }

  /** The step's output when there is nowhere to look. */
  nowhere(): Output {
    return { found: false, ...(this.config.count === true ? { count: 0, claimedCount: 0, countMore: false } : {}) };
  }

  /**
   * Every repository by the first way, then by the next, until one has an issue.
   *
   * ⚠ A WAY OF LOOKING THAT ANOTHER FOLLOWS HAS ITS SHARE OF THE TIME ONLY: replies that take all of it to look for would keep new issues
   * from ever being seen, run after run.
   */
  async find(query: IssueQuery, looks: readonly Look[], commented: CommentedIssues | null): Promise<Output> {
    let none: Output = {};
    for (const [index, look] of looks.entries()) {
      this.mayPass = index < looks.length - 1;
      this.lookEndsAt = this.now() + (this.deadlineAt - this.now()) / (looks.length - index);
      for (const row of this.order) {
        if (this.stopped || (this.mayPass && this.now() >= this.lookEndsAt) || (commented?.stopped && (this.mayPass || this.read.size > 0))) break;
        const output = await this.visit(row, () => {
          if (commented) commented.filtered = 0;
          return look({ ...query, project: row.project });
        });
        if (this.stale) return { found: false };
        if (!output) continue;
        this.skipped = together(this.skipped, output.skipped as IssueSkipped | undefined);
        const said = { ...output, ...(this.skipped ? { skipped: this.skipped } : {}) };
        if (output.found === true) return { ...said, repository: repositoryOf(row), ...this.told() };
        none = said;
      }
    }
    return { ...none, found: false, ...this.ended() };
  }

  /** How many issues all of them have together. */
  async count(query: IssueQuery, count: (query: IssueQuery) => Promise<Output>, commented: CommentedIssues | null): Promise<Output> {
    const sum = { count: 0, claimedCount: 0, countMore: false };
    for (const row of this.order) {
      if (this.stopped || (commented?.stopped && this.read.size > 0)) break;
      const output = await this.visit(row, () => count({ ...query, project: row.project }));
      if (!output) continue;
      sum.count += Number(output.count);
      sum.claimedCount += Number(output.claimedCount);
      sum.countMore ||= output.countMore === true;
    }
    const ended = this.ended();
    return { found: sum.count > 0, ...sum, countMore: sum.countMore || this.unread() > 0, ...ended };
  }

  /** One repository's answer; null when it could not be read, which is noted, or when this way found nothing to say. */
  private async visit(row: IssueProject, look: () => Promise<Output | null>): Promise<Output | null> {
    if (this.failed.has(row)) return null;
    if (this.now() >= this.deadlineAt) {
      this.stopped = true;
      return null;
    }
    this.last = row;
    try {
      const output = await look();
      if (!this.mayPass) this.read.add(row);
      return output;
    } catch (error) {
      if (this.taking || !(error instanceof TrackerFailure) || error.status === 401 || NOT_OF_ONE.has(error.code)) throw error;
      // Its share is over, and not the step's time: the next way of looking comes to this repository again.
      if (this.mayPass && error.code === "ISSUE_STEP_TIME_UP" && this.now() < this.deadlineAt) return null;
      this.failed.add(row);
      this.errors.push({ project: row.project, code: error.code, status: error.status });
      this.retry ||= error.retry === "policy";
      if (error.code === "ISSUE_TRACKER_RATE_LIMITED") this.limited += 1;
      this.stopped = error.code === "ISSUE_STEP_TIME_UP" || this.limited >= LIMITED_MAX;
      return null;
    }
  }

  /** How many were neither read nor failed. */
  private notLooked(): number {
    return this.order.filter((row) => !this.read.has(row) && !this.failed.has(row)).length;
  }

  private unread(): number {
    return this.errors.length + this.notLooked();
  }

  /** What the output says beside the issue. */
  private told(): Output {
    return {
      ...(this.errors.length > 0 ? { projectErrors: this.errors } : {}),
      // ⚠ A RUN ABOUT ONE ISSUE DOES NOT MOVE THE ROUND ON: it went where it was sent.
      ...(this.last && !this.bound ? { lastProject: this.last.project } : {}),
    };
  }

  /** The same after a walk that found nothing, or the failure when "nothing" would not be true. */
  private ended(): Output {
    const notLooked = this.notLooked();
    const told = { ...this.told(), ...(notLooked > 0 ? { projectsNotLooked: notLooked } : {}) };
    const retry = this.retry || notLooked > 0 ? "policy" : "never";
    const why = this.errors.map(({ project, code, status }) => `${project} (${status ?? code})`).join(", ");
    if (this.read.size === 0) {
      throw new TrackerFailure("ISSUE_PROJECTS_FAILED", `None of the repositories could be read${why ? `: ${why}` : " in the step's time"}`, retry, null, undefined, told);
    }
    if (this.config.recentMinutes !== undefined && this.config.count !== true && this.unread() > 0) {
      throw new TrackerFailure("ISSUE_RECENT_UNKNOWN", `Not every repository could be read, so it is not known whether anything new came${why ? `: ${why}` : ""}`, retry, null, undefined, told);
    }
    return told;
  }
}

function repositoryOf({ project, base, check, land }: IssueProject): IssueRepository {
  return { project, base, check, land };
}
