/**
 * What a workflow remembers of each issue its runs are about: one row of `workflow_issues` per workflow and issue, which outlives
 * the runs. `subject.set` writes it, `{{ subject.state.<name> }}` and the `state` filter of `issue.find` read it.
 *
 * ⚠ TWO RUNS MAY WRITE ONE ISSUE AT THE SAME MOMENT, from two servers of one database: a row is exchanged by its `revision`, so the
 * one that comes second reads what the first wrote and adds its own names to it. Of one name, the later value stays.
 *
 * ⚠ A VALUE MAY BE A STRANGER'S TEXT: it is never logged, audited or put into an error.
 */
import { changedState, ISSUE_STATE_LIMITS, issueStateValues, stateChange, stateConditions, stateFits, readsLastComment, type IssueStateCondition } from "@pdmux/core";
import { IsNull, LessThan, type EntityManager, type Repository } from "typeorm";

import { WELL_FORMED_JSON } from "../common/text-cut";
import { WorkflowIssueRecord } from "./workflow.entity";

const DAY_MS = 86_400_000;
/** How often a write is tried over when another one came first. Each time somebody else's went through. */
const WRITE_TRIES = 50;

/** A failure a step reports as it is. */
export class IssueMemoryFailure extends Error {
  constructor(readonly code: "SUBJECT_MISSING" | "SUBJECT_VALUE_TOO_LONG" | "SUBJECT_STATE_FULL" | "SUBJECT_STATE_BUSY", message: string) {
    super(message);
  }
}

export interface StateChange {
  values: Record<string, string>;
  cleared: string[];
}

/** The values a `subject.set` fills in, as a change; a value that is too long is named by its name, never quoted. */
export function changeOf(values: ReadonlyArray<readonly [string, string]>): StateChange {
  const change = stateChange(values);
  // As the column keeps them (no NUL, no lone surrogate), so that what a step says it wrote is what is read back.
  if (change.ok) return { values: textsOf(WELL_FORMED_JSON.to(change.values)), cleared: change.cleared };
  throw new IssueMemoryFailure("SUBJECT_VALUE_TOO_LONG", `The value of ${change.name} is ${change.length} characters long, and one holds at most ${ISSUE_STATE_LIMITS.value}. Nothing was remembered`);
}

/** The text values of a row's `state`, whatever else a later version may have put there. */
function textsOf(state: unknown): Record<string, string> {
  if (typeof state !== "object" || state === null || Array.isArray(state)) return {};
  return Object.fromEntries(Object.entries(state).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

/** A new row reserves space under a workflow lock. SQLite serializes the enclosing transactions. */
export async function lockIssueSpace(manager: EntityManager, id: string): Promise<void> {
  if (manager.connection.options.type === "postgres") {
    await manager.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", ["workflow-issues:" + id]);
  }
}

export class WorkflowIssueMemory {
  constructor(private readonly rows: Repository<WorkflowIssueRecord>, private readonly now: () => number) {}

  async read(workflowId: string, subjectKey: string): Promise<Record<string, string>> {
    return textsOf((await this.rows.findOne({ where: { workflowId, subjectKey }, select: { workflowId: true, subjectKey: true, state: true } }))?.state);
  }

  async write(of: { workflowId: string; organizationId: string; subject: { key: string; url: string | null } }, change: StateChange): Promise<void> {
    const { workflowId, organizationId, subject } = of;
    const where = { workflowId, subjectKey: subject.key };
    for (let attempt = 0; attempt < WRITE_TRIES; attempt += 1) {
      const row = await this.rows.findOne({ where });
      const at = new Date(this.now());
      if (row) {
        const changed = await this.rows.update({ ...where, revision: row.revision }, { state: changedState(textsOf(row.state), change), subjectUrl: subject.url ?? row.subjectUrl, revision: row.revision + 1, updatedAt: at });
        if (changed.affected) return;
        continue;
      }
      // Clearing what was never written leaves no row behind.
      if (Object.keys(change.values).length === 0) return;
      const made = await this.rows.manager.transaction(async (manager) => {
        await lockIssueSpace(manager, workflowId);
        const rows = manager.getRepository(WorkflowIssueRecord);
        if (await rows.existsBy(where)) return false;
        await new WorkflowIssueMemory(rows, this.now).makeRoom(workflowId);
        await rows.insert({ ...where, organizationId, subjectUrl: subject.url, state: change.values, tries: null, triesFrom: null, revision: 1, createdAt: at, updatedAt: at });
        return true;
      });
      if (made) return;
    }
    throw new IssueMemoryFailure("SUBJECT_STATE_BUSY", "Other runs kept writing what is remembered of this issue; nothing of this step was");
  }

  /**
   * A row that remembers nothing gives way at once, and then the one nobody touched longest, if that is a year. Nothing younger goes:
   * a value that is silently gone would make a workflow do again what it had done.
   */
  async makeRoom(workflowId: string): Promise<void> {
    if ((await this.rows.count({ where: { workflowId } })) < ISSUE_STATE_LIMITS.issues) return;
    const select = { workflowId: true, subjectKey: true, revision: true } as const;
    const order = { updatedAt: "ASC" } as const;
    const empty = await this.rows.createQueryBuilder("i").where(`i.workflowId = :workflowId AND i.tries IS NULL AND i.triesFrom IS NULL AND i.state = '{}'`, { workflowId })
      .andWhere("i.claimRunId IS NULL AND i.seenCommentAt IS NULL AND i.stageSeenAt IS NULL AND i.giveBackCode IS NULL")
      .orderBy("i.updatedAt", "ASC").limit(1).getOne();
    const old = empty ?? (await this.rows.findOne({ where: { workflowId, claimRunId: IsNull(), updatedAt: LessThan(new Date(this.now() - ISSUE_STATE_LIMITS.idleDays * DAY_MS)) }, select, order }));
    if (!old) {
      throw new IssueMemoryFailure("SUBJECT_STATE_FULL", `This workflow already remembers ${ISSUE_STATE_LIMITS.issues} issues and each was touched within a year. Forget some of them on the workflow's issues, then run the step again`);
    }
    const removed = await this.rows.delete({ workflowId, subjectKey: old.subjectKey, revision: old.revision, claimRunId: IsNull() });
    if (!removed.affected) throw new IssueMemoryFailure("SUBJECT_STATE_BUSY", "The issue changed while making room. Try again");
  }
}

/** Steps as far as a dry run's own writes are read from them. */
interface DoneStep {
  nodeType: string;
  status: string;
  output: Record<string, unknown> | null;
  finishedAt: Date | null;
}

/** What a dry run would have written so far, for its later steps: it writes nothing, so its own steps are where it is. */
export function dryState(key: string, stored: Record<string, string>, steps: readonly DoneStep[]): Record<string, string> {
  const done = steps.filter((step) => step.nodeType === "subject.set" && step.status === "succeeded" && step.output?.subject === key);
  return done
    .sort((a, b) => (a.finishedAt?.getTime() ?? 0) - (b.finishedAt?.getTime() ?? 0))
    .reduce((state, { output }) => changedState(state, { values: textsOf(output?.values), cleared: Array.isArray(output?.cleared) ? output.cleared.filter((name): name is string => typeof name === "string") : [] }), stored);
}

/** The `state` filter of one `issue.find`, or null when it has none. */
export class StateFilter {
  /** Whether the newest comment has to be read for it. */
  readonly needsComment: boolean;
  private readonly first: Array<[string, IssueStateCondition]>;
  private readonly last: Array<[string, IssueStateCondition]>;

  private constructor(conditions: Array<[string, IssueStateCondition]>, private readonly read: (key: string) => Promise<Record<string, string>>) {
    this.first = conditions.filter(([, condition]) => !readsLastComment(condition));
    this.last = conditions.filter(([, condition]) => readsLastComment(condition));
    this.needsComment = this.last.length > 0;
  }

  static of(config: Record<string, unknown>, read: (key: string) => Promise<Record<string, string>>): StateFilter | null {
    const conditions = stateConditions(config.state);
    return conditions.length > 0 ? new StateFilter(conditions, read) : null;
  }

  /**
   * What is decided without asking the tracker: false when the issue is not one to find, or what is left to ask once its newest
   * comment is known (`""` without one).
   */
  async meets(key: string): Promise<false | ((lastComment: string) => boolean)> {
    const stored = await this.read(key);
    const fits = (conditions: Array<[string, IssueStateCondition]>, lastComment = ""): boolean => {
      const state = issueStateValues(conditions.map(([name]) => name), stored);
      return conditions.every(([name, condition]) => stateFits(state[name] ?? "", condition, lastComment));
    };
    return fits(this.first) && ((lastComment) => fits(this.last, lastComment));
  }
}
