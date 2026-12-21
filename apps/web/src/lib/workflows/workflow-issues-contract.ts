/**
 * What the three routes of a workflow's issues answer, as the screens read them:
 *
 *   GET  /workflows/:workflowId/issues?search=&stage=&cursor=&limit=     -> `IssuePage`
 *   GET  /workflows/:workflowId/issues/moves?subject=<key>               -> `IssueMoves`
 *   POST /workflows/:workflowId/issues/forget { subject, names? }        -> `IssueForgotten`
 *
 * ⚠ THE ONE PLACE THAT SAYS IT ON THE WEB'S SIDE. The answers the tests use are typed by this file
 * (`apps/web/test/workflow-issues-answers.ts`), so a change of the API's view is made here first and shows up there.
 *
 * A field marked `asked` is one the screen draws when it is there and does without when it is not: the routes do not
 * promise it.
 */
import type { WorkflowRunStatus } from "./types";

/** How many issues one page asks for; the API's own default. */
export const ISSUE_PAGE = 50;

/** Where a run left its issue: how often this workflow's runs about it ended each way, and when the last one did. */
export interface IssueTries {
  succeeded: number;
  failed: number;
  cancelled: number;
  "handed-over": number;
  lastEndAt: string | null;
}

/** ⚠ The stage it was SEEN in, not the one it is in: nobody watches the tracker between runs. */
export interface IssueStageSeen {
  id: string;
  seenAt: string;
}

/** A run that took the issue and has not given it up, and the stage it took it from. */
export interface IssueClaim {
  runId: string;
  from: string | null;
}

/** Putting the issue back where the run took it: `waiting` to be tried (again), or `left` where it is, with why. */
export interface IssueGiveBack {
  state: "waiting" | "left";
  code: string | null;
  nextAt: string | null;
}

/** When a value was written, and by which run. */
export interface IssueValueWritten {
  at: string;
  runId: string | null;
  /** `false` once that run's record is deleted; absent when the API does not say. */
  runKept?: boolean;
}

export interface IssueRecord {
  subject: {
    key: string;
    url: string | null;
    /** asked: the issue's title when a run last read it. */
    title?: string | null;
  };
  /** The remembered values by name. `null` is a value this reader may not see (a read-tier key), never an empty one. */
  state: Record<string, string | null>;
  /** asked: when and by which run each value was written, by the same names. */
  written?: Record<string, IssueValueWritten>;
  /** null when no try is kept. */
  tries: IssueTries | null;
  /** null when no stage is known: nobody has seen one, or the tracker's values fit none or several. */
  stage: IssueStageSeen | null;
  claim: IssueClaim | null;
  giveBack: IssueGiveBack | null;
  /** null when the run's record is deleted, or no run about the issue has been kept. */
  lastRun: { id: string; status: WorkflowRunStatus; finishedAt: string | null } | null;
  updatedAt: string;
}

/** One page, the issue that changed last first. `total` counts every issue that fits `search` and `stage`. */
export interface IssuePage {
  issues: IssueRecord[];
  total: number;
  /** Where the next page starts; null on the last one. */
  cursor: string | null;
}

/**
 * `claim`: a run took the issue. `move`: a run moved it. `give-back`: pdmux put it back after a run that did not finish
 * its work. `seen`: somebody or something outside pdmux had moved it.
 */
export type IssueMoveKind = "claim" | "move" | "give-back" | "seen";
/** `sending`: written down before it was sent, and no answer yet. `left`: not sent, because the issue was no longer as pdmux had left it. */
export type IssueMoveStatus = "sending" | "done" | "refused" | "left";

/** One row of the record of moves, by the names of the table's columns. */
export interface IssueMove {
  id: string;
  /** null for what was moved outside pdmux. */
  runId: string | null;
  stepId: string | null;
  /** A kind or a status this screen does not know comes from a newer API: the screen says the move and not why. */
  kind: IssueMoveKind | (string & {});
  status: IssueMoveStatus | (string & {});
  fromStage: string | null;
  toStage: string | null;
  /**
   * The tracker's account of the assignee before and after; null is nobody. ⚠ Both are ABSENT for a member who reads the
   * workflow through a team share, which is not the same as nobody.
   */
  assigneeBefore?: string | null;
  assigneeAfter?: string | null;
  code: string | null;
  createdAt: string;
  endedAt: string | null;
  /** asked: `false` once the run's record is deleted; absent when the API does not say. */
  runKept?: boolean;
}

/** The moves of one issue that are kept: the newest 50, for a year. */
export interface IssueMoves {
  moves: IssueMove[];
}

/** Forgetting: `names` for single values, left out for every value and the tries. `null` when nothing is left about the issue. */
export interface IssueForgotten {
  issue: IssueRecord | null;
}

/** What the definition says about its issues (`issues` beside its nodes), as far as the screens read it. */
export interface IssueStageDefinition {
  id: string;
  label: string;
  /** Only people move an issue here. */
  peopleOnly: boolean;
}
