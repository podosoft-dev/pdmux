import { githubIssueStage, parseIssueKey, peopleOnlyUpdate, type IssueStage } from "@pdmux/core";
import { labelNames } from "./github-conditions";
import { changeProject, projectPath, projectValues, type ProjectValues } from "./github-project";
import { isoTime, shortUrl } from "./issue-detail";
import { allowMove, invalidAnswer, requireStage, StageGuard } from "./stage-guards";
import { isRecord, stringOf, TrackerFailure, type IssueChange, type IssueStageSnapshot, type IssueTrackerClient, type IssueUpdateResult, type TrackerRequest } from "./tracker";

interface Read {
  snapshot: IssueStageSnapshot;
  state: "open" | "closed";
  labels: Set<string>;
  projects: ProjectValues;
  stage: IssueStage | undefined;
  multiple: boolean;
}

function assertWritable(read: Read): void {
  allowMove(read.stage);
  if (read.multiple) throw new TrackerFailure("ISSUE_ELSEWHERE", "The issue has multiple assignees", "never");
}

export function githubStages(
  request: TrackerRequest, webOrigin: string | null, update: IssueTrackerClient["update"],
): Required<Pick<IssueTrackerClient, "moveStage" | "stageOf">> & { protect(key: string, change: IssueChange): Promise<void> } {
  const guard = new StageGuard();
  async function read(key: string, stages: readonly IssueStage[]): Promise<Read> {
    const parsed = parseIssueKey("github", key);
    if (parsed?.kind !== "github") throw new TrackerFailure("ISSUE_KEY_INVALID", "Use a GitHub issue key (owner/repo#123)", "never");
    const repo = `${encodeURIComponent(parsed.owner)}/${encodeURIComponent(parsed.repo)}`;
    const { json } = await request({ method: "GET", path: `/repos/${repo}/issues/${parsed.number}` });
    if (!isRecord(json) || (json.state !== "open" && json.state !== "closed") || !Array.isArray(json.labels) || "pull_request" in json) {
      invalidAnswer("GitHub did not return an issue with a state and labels");
    }
    const labels = labelNames(json);
    if (labels.has("")) invalidAnswer("GitHub did not name an issue label");
    const assigned = Array.isArray(json.assignees) ? json.assignees : json.assignee === null ? [] : [json.assignee];
    const assigneeId = isRecord(assigned[0]) ? stringOf(assigned[0].login) : "";
    if (!assigneeId && (assigned.length || json.assignee)) invalidAnswer("GitHub did not identify the assignee");
    const projects = await projectValues(request, stages, repo, json.id, webOrigin);
    const stage = githubIssueStage(stages, json.state, [...labels], projects.byStage);
    const snapshot = {
      stage: stage?.id ?? null, assigneeId: assigneeId || null, url: shortUrl(stringOf(json.html_url)), updatedAt: isoTime(json.updated_at),
    };
    return { snapshot, state: json.state, labels, projects, stage, multiple: assigned.length > 1 };
  }

  return {
    async stageOf(key, stages): Promise<IssueStageSnapshot> {
      return guard.remember(key, (await read(key, stages)).snapshot);
    },

    async protect(key, change): Promise<void> {
      const { stages, addLabels, removeLabels, status } = change;
      if (!stages?.some((s) => s.peopleOnly && s.github) || (!status && !addLabels.length && !removeLabels.length)) return;
      if (peopleOnlyUpdate(stages, status, addLabels, removeLabels, "github")) {
        throw new TrackerFailure("STAGE_PEOPLE_ONLY", "Only a person may move this issue to the selected stage", "never");
      }
      const touches = new Set([...addLabels, ...removeLabels].map((name) => name.toLowerCase()));
      if (!status && !stages.some(({ github }) => github?.label && touches.has(github.label.toLowerCase()))) return;
      // A state change may reveal a label or project option that was already on the issue.
      const now = await read(key, stages);
      allowMove(now.stage);
      const labels = new Set(now.labels);
      for (const label of addLabels) labels.add(label.toLowerCase());
      for (const label of removeLabels) labels.delete(label.toLowerCase());
      const state = status?.split(":")[0] ?? now.state;
      for (const stage of stages) {
        if (stage.peopleOnly && (stage.github?.label || stage.github?.project)) {
          allowMove(githubIssueStage([stage], state, [...labels], now.projects.byStage));
        }
      }
      allowMove(githubIssueStage(stages, state, [...labels], now.projects.byStage));
    },

    async moveStage(key, stages, to, assignee, comment): Promise<IssueUpdateResult> {
      const target = requireStage(stages, to, "github").github!;
      const now = await read(key, stages);
      guard.check(key, now.snapshot);
      assertWritable(now);
      const entering = target.project;
      if (entering && !now.projects.items.has(projectPath(entering.owner, entering.number))) {
        throw new TrackerFailure("STAGE_NOT_IN_PROJECT", "This issue is not in the selected GitHub project", "never");
      }
      if (!now.stage && stages.some((s) => githubIssueStage([s], now.state, [...now.labels], now.projects.byStage))) {
        throw new TrackerFailure("ISSUE_ELSEWHERE", "The issue is in more than one stage", "never");
      }
      const nextLabel = target.label?.toLowerCase();
      const addLabels = target.label && !now.labels.has(target.label.toLowerCase()) ? [target.label] : [];
      const previous = now.stage?.github?.label;
      const removeLabels = previous && previous.toLowerCase() !== nextLabel ? [previous] : [];
      // A label for another state may become active when the issue is opened or closed.
      // Never reveal a protected label or disturb an unrelated stage to make a move fit.
      const remaining = new Set(now.labels);
      for (const label of removeLabels) remaining.delete(label.toLowerCase());
      for (const stage of stages) {
        const gh = stage.github;
        if (gh?.state !== target.state || stage.id === to) continue;
        if ((gh.label && remaining.has(gh.label.toLowerCase())) ||
            (gh.project && now.projects.byStage.get(stage.id) === gh.project.optionId && stage !== now.stage &&
              !(entering && projectPath(entering.owner, entering.number) === projectPath(gh.project.owner, gh.project.number) && entering.fieldId === gh.project.fieldId))) {
          allowMove(stage);
          throw new TrackerFailure("ISSUE_ELSEWHERE", "The requested move would reveal a different stage", "never");
        }
      }
      await changeProject(request, now.projects, now.stage?.github?.project, entering);
      const result = await update(key, {
        addLabels, removeLabels, status: now.state === target.state ? null : target.state, assignee, comment,
      });
      return { ...result, url: result.url ?? now.snapshot.url };
    },
  };
}
