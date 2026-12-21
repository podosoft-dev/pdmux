import type { IssueStage } from "@pdmux/core";
import { TrackerFailure, type IssueStageSnapshot } from "./tracker";

export function requireStage(stages: readonly IssueStage[], to: string, kind: "jira" | "github"): IssueStage {
  const stage = stages.find((entry) => entry.id === to);
  if (!stage?.[kind]) throw new TrackerFailure("STAGE_NOT_MAPPED", `The stage ${to} has no ${kind} mapping`, "never");
  allowMove(stage);
  return stage;
}

export function allowMove(stage: IssueStage | undefined): void {
  if (stage?.peopleOnly) throw new TrackerFailure("STAGE_PEOPLE_ONLY", "Only a person may move an issue into or out of this stage", "never");
}

/** The engine already checked the expected stage and owner. Keep its last read for this step only. */
export class StageGuard {
  private last: { key: string; seen: IssueStageSnapshot } | undefined;

  remember(key: string, seen: IssueStageSnapshot): IssueStageSnapshot {
    this.last = { key, seen };
    return seen;
  }

  check(key: string, now: IssueStageSnapshot): void {
    const before = this.last?.key === key ? this.last.seen : undefined;
    this.last = undefined;
    if (before && (before.stage !== now.stage || before.assigneeId !== now.assigneeId)) {
      throw new TrackerFailure("ISSUE_ELSEWHERE", "The issue's stage or assignment changed before the move", "never");
    }
  }
}

export function invalidAnswer(message: string): never {
  throw new TrackerFailure("ISSUE_TRACKER_ANSWER_INVALID", message, "never");
}
