import { peopleOnlyUpdate, type IssueStage } from "@pdmux/core";
import { short } from "./issue-detail";
import { allowMove, invalidAnswer } from "./stage-guards";
import { isRecord, stringOf, TrackerFailure, type IssueUpdateResult, type TrackerRequest } from "./tracker";

interface Transition {
  id: string;
  name: string;
  statusId: string;
  status: string;
}

export interface JiraStatus {
  id: string;
  name: string;
}

export interface JiraTransition {
  id: string | null;
  status: NonNullable<IssueUpdateResult["status"]>;
}

export function statusOf(item: unknown): JiraStatus {
  const status = isRecord(item) && isRecord(item.fields) && isRecord(item.fields.status) ? item.fields.status : {};
  return { id: stringOf(status.id), name: stringOf(status.name) };
}

/** Resolve before the first write when a workflow protects stages. The transition name may differ from its destination. */
export async function planTransition(
  request: TrackerRequest, issuePath: string, key: string, current: JiraStatus,
  stages: readonly IssueStage[], target: string | readonly string[],
): Promise<JiraTransition> {
  const byName = typeof target === "string";
  const wanted = byName ? target.trim().toLowerCase() : "";
  const protectedStages = stages.some((stage) => stage.jira && stage.peopleOnly);
  if (protectedStages && !current.id) invalidAnswer("Jira did not identify the current status");
  if (byName ? current.name.toLowerCase() === wanted : target.includes(current.id)) {
    return { id: null, status: { from: current.name, to: current.name, transition: null } };
  }
  allowMove(stages.find((stage) => stage.jira?.statuses.includes(current.id)));
  const listed = await request({ method: "GET", path: `${issuePath}/transitions` });
  if (!isRecord(listed.json) || !Array.isArray(listed.json.transitions)) invalidAnswer("Jira did not return a list of transitions");
  const transitions: Transition[] = listed.json.transitions.filter(isRecord).filter((t) => t.isAvailable !== false).map((t) => ({
    id: stringOf(t.id), name: stringOf(t.name), statusId: isRecord(t.to) ? stringOf(t.to.id) : "", status: isRecord(t.to) ? stringOf(t.to.name) : "",
  }));
  let chosen: Transition | undefined;
  if (byName) {
    chosen = transitions.find((t) => t.name.toLowerCase() === wanted) ?? transitions.find((t) => t.status.toLowerCase() === wanted);
  } else {
    for (const id of target) {
      chosen = transitions.find((t) => t.statusId === id);
      if (chosen) break;
    }
  }
  if (!chosen) {
    const offered = transitions.slice(0, 10).map((t) => short(`${t.name} → ${t.status}`, 160)).join(", ");
    throw new TrackerFailure(byName ? "ISSUE_TRANSITION_NOT_FOUND" : "STAGE_UNREACHABLE",
      `${key} in ${current.name || "its status"} has no transition named or leading to ${target}${offered ? `; it offers ${offered}` : ""}`, "never");
  }
  if (!chosen.id || (protectedStages && !chosen.statusId)) invalidAnswer("Jira did not identify a transition and its destination");
  if (peopleOnlyUpdate(stages, chosen.statusId, [], [], "jira")) {
    throw new TrackerFailure("STAGE_PEOPLE_ONLY", "Only a person may move the issue to this status", "never");
  }
  return { id: chosen.id, status: { from: current.name || null, to: chosen.status || String(target), transition: chosen.name || null } };
}

export async function applyTransition(request: TrackerRequest, issuePath: string, plan: JiraTransition): Promise<void> {
  if (plan.id === null) return;
  try {
    await request({ method: "POST", path: `${issuePath}/transitions`, body: { transition: { id: plan.id } } });
  } catch (error) {
    if (!(error instanceof TrackerFailure) || ![400, 403, 409, 422].includes(error.status ?? 0) || error.retry === "policy") throw error;
    throw new TrackerFailure("ISSUE_TRANSITION_REFUSED", `Jira refused the transition to ${plan.status.to}. Check permissions and required fields.`, "never", error.status);
  }
}
