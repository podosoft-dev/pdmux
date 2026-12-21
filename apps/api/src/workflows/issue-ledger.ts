import { ISSUE_STATE_LIMITS, ISSUE_STATE_NAME, RUN_SUBJECT_KEY_MAX, textLength } from "@pdmux/core";
import type { EntityManager } from "typeorm";

import { AppException } from "../common/app-exception";
import { assertStorable } from "../common/text-cut";
import { WorkflowIssueRecord, WorkflowRun, type FoldedTries, type WorkflowRunStatus } from "./workflow.entity";
import { WorkflowIssueMove } from "./issue-move.entity";

export interface IssueFilter {
  search?: string;
  stage?: string;
  cursor?: string;
  limit?: string | number;
}

interface IssueView {
  subject: { key: string; url: string | null };
  state: Record<string, string | null>;
  stage: { id: string; seenAt: string } | null;
  claim: { runId: string; from: string } | null;
  giveBack: { state: "waiting" | "left"; code: string | null; nextAt: string | null } | null;
  tries: Omit<FoldedTries, "lastWriteAt"> | null;
  lastRun: { id: string; status: WorkflowRunStatus; finishedAt: string | null } | null;
  updatedAt: string;
}

export interface IssuesPage {
  issues: IssueView[];
  total: number;
  cursor: string | null;
}

export interface ForgetIssue {
  subject: string;
  names?: string[];
}

export interface Forgotten {
  names: string[];
  issue: IssueView | null;
}

function invalid(message: string): never {
  throw new AppException("VALIDATION_ERROR", message, 400);
}

export function checkIssueKey(key: unknown): asserts key is string {
  if (typeof key !== "string" || !key.trim() || textLength(key) > RUN_SUBJECT_KEY_MAX) invalid("Give the issue's key");
  assertStorable({ subject: key });
}

/** Names only, never a value, can be given to the audit log or a confirmation request. */
function validateForget({ subject, names }: ForgetIssue): void {
  checkIssueKey(subject);
  if (names === undefined) return;
  if (!Array.isArray(names) || names.length < 1 || names.length > ISSUE_STATE_LIMITS.names || names.some((name) => typeof name !== "string" || !ISSUE_STATE_NAME.test(name))) {
    invalid("Give one or more state names, or leave names out to forget all values and tries");
  }
}

function shownTries(tries: FoldedTries | null): IssueView["tries"] {
  if (!tries) return null;
  const { lastWriteAt: _write, reset: _reset, ...counts } = tries;
  return counts;
}

/** A page of what the workflow remembers. The scope and right to manage it are checked by WorkflowsService. */
export class IssueLedger {
  constructor(private readonly db: EntityManager, private readonly workflowId: string, private readonly now: () => number) {}

  async list(filter: IssueFilter, readKey: boolean): Promise<IssuesPage> {
    const { search = "", cursor = "", stage = "" } = filter;
    const limit = Number(filter.limit ?? 50);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) invalid("limit is an integer from 1 to 200");
    if ([search, cursor, stage].some((item) => typeof item !== "string" || textLength(item) > RUN_SUBJECT_KEY_MAX)) invalid("Invalid issue filter");
    assertStorable({ search, cursor, stage });
    const query = this.db.getRepository(WorkflowIssueRecord).createQueryBuilder("i")
      .where("i.workflowId = :id", { id: this.workflowId })
      .andWhere("(i.state <> '{}' OR i.tries IS NOT NULL OR i.stage IS NOT NULL OR i.claimRunId IS NOT NULL)");
    if (stage) query.andWhere("i.stage = :stage", { stage });
    if (search) query.andWhere("LOWER(i.subjectKey) LIKE LOWER(:search) ESCAPE '!'", { search: "%" + search.replace(/[!%_]/g, "!$&") + "%" });
    const total = await query.getCount();
    // The key is unique in this workflow and never changes when a run updates its values.
    if (cursor) query.andWhere("i.subjectKey > :cursor", { cursor });
    const rows = await query.orderBy("i.subjectKey", "ASC").limit(limit + 1).getMany();
    const page = rows.slice(0, limit);
    return { issues: await this.views(page, readKey), total, cursor: rows.length > limit ? page.at(-1)?.subjectKey ?? null : null };
  }

  private async views(rows: WorkflowIssueRecord[], readKey: boolean): Promise<IssueView[]> {
    if (!rows.length) return [];
    const runs = await this.db.getRepository(WorkflowRun).createQueryBuilder("r")
      .select(["r.subjectKey", "r.id", "r.status", "r.finishedAt"])
      .where("r.workflowId = :workflowId AND r.dryRun = :dry AND r.subjectKey IN (:...keys)", { workflowId: this.workflowId, dry: false, keys: rows.map((row) => row.subjectKey) })
      .andWhere((qb) => `r.id = ${qb.subQuery().select("last.id").from(WorkflowRun, "last")
        .where("last.workflowId = :workflowId AND last.dryRun = :dry AND last.subjectKey = r.subjectKey")
        .orderBy("last.createdAt", "DESC").addOrderBy("last.id", "DESC").limit(1).getQuery()}`)
      .getMany();
    const latest = new Map(runs.map((run) => [run.subjectKey, run]));
    return rows.map(({ subjectKey, subjectUrl, state, updatedAt, tries, stage, stageSeenAt, claim, claimRunId, giveBackCode, giveBackDueAt }) => {
      const run = latest.get(subjectKey);
      return {
        subject: { key: subjectKey, url: subjectUrl },
        state: readKey ? Object.fromEntries(Object.keys(state).map((name) => [name, null])) : state,
        stage: stage && stageSeenAt ? { id: stage, seenAt: stageSeenAt.toISOString() } : null,
        claim: claimRunId && claim ? { runId: claimRunId, from: claim.from } : null,
        giveBack: giveBackDueAt || giveBackCode ? { state: giveBackDueAt ? "waiting" : "left", code: giveBackCode, nextAt: giveBackDueAt?.toISOString() ?? null } : null,
        tries: shownTries(tries),
        lastRun: run ? { id: run.id, status: run.status, finishedAt: run.finishedAt?.toISOString() ?? null } : null,
        updatedAt: updatedAt.toISOString(),
      };
    });
  }

  async moves(subjectKey: string, withheld: boolean): Promise<{ moves: WorkflowIssueMove[] }> {
    const moves = await this.db.getRepository(WorkflowIssueMove).find({
      where: { workflowId: this.workflowId, subjectKey }, order: { createdAt: "DESC", id: "DESC" }, take: 50,
    });
    if (withheld) for (const move of moves) {
      move.assigneeBefore = null;
      move.assigneeAfter = null;
    }
    return { moves };
  }

  async forget(input: ForgetIssue, preview: boolean): Promise<Forgotten> {
    validateForget(input);
    const where = { workflowId: this.workflowId, subjectKey: input.subject };
    const repo = this.db.getRepository(WorkflowIssueRecord);
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const row = await repo.findOneBy(where);
      if (!input.names && row?.claimRunId) throw new AppException("ISSUE_CLAIM_OPEN", "Wait for the run holding this issue to finish", 409);
      if (!row || (!row.tries && !Object.keys(row.state).length)) throw new AppException("ISSUE_MEMORY_NOT_FOUND", "Nothing is remembered of this issue", 404);
      const names = Object.keys(row.state).filter((name) => !input.names || input.names.includes(name));
      if (preview) return { names, issue: null };
      const state = Object.fromEntries(Object.entries(row.state).filter(([name]) => !names.includes(name)));
      const updatedAt = new Date(this.now());
      const patch = {
        state, revision: row.revision + 1, updatedAt,
        // Keep the cutoff even on an otherwise empty row. Old runs must never bring back the forgotten tries.
        ...(input.names ? {} : { tries: null, triesFrom: updatedAt }),
      };
      const changed = await repo.update({ ...where, revision: row.revision }, patch);
      if (!changed.affected) continue;
      const after = { ...row, ...patch };
      const issue = after.stage || after.tries || Object.keys(state).length ? (await this.views([after], false))[0] ?? null : null;
      return { names, issue };
    }
    throw new AppException("SUBJECT_STATE_BUSY", "This issue kept changing. Try again", 409);
  }
}
