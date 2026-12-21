import { GITHUB_REPO_PATTERN, ISSUE_LABEL_PATTERN } from "@pdmux/core";
import { AppException } from "../common/app-exception";
import { createEgressSender, type EgressSender } from "../http-connections/http-egress";
import type { ResolvedConnection } from "../http-connections/http-connections.service";
import { projectFields, type ProjectField } from "./github-project";
import { PROJECT_KEY } from "./jira";
import { invalidAnswer } from "./stage-guards";
import { isRecord, stringOf, TrackerFailure, trackerRequester, type TrackerRequest } from "./tracker";

interface Status {
  id: string;
  name: string;
  issueTypes: string[];
}

export interface StageValuesQuery {
  project?: string;
  owner?: string;
  number?: string;
}
type StageValues = { kind: "jira"; statuses: Status[] } | { kind: "github"; labels: string[]; fields?: ProjectField[] };

/** Jira groups by issue type. A status id shared by several types is one choice. */
function jiraStatuses(json: unknown): Status[] {
  if (!Array.isArray(json)) invalidAnswer("Jira did not return a list of issue types");
  const values = new Map<string, Status>();
  for (const type of json) {
    if (!isRecord(type) || !Array.isArray(type.statuses)) invalidAnswer("Jira did not list statuses for an issue type");
    for (const entry of type.statuses) {
      if (!isRecord(entry) || !/^\d{1,32}$/.test(stringOf(entry.id)) || !stringOf(entry.name)) invalidAnswer("Jira did not identify a status");
      const id = stringOf(entry.id);
      const status: Status = values.get(id) ?? { id, name: stringOf(entry.name), issueTypes: [] };
      const name = stringOf(type.name);
      if (name && !status.issueTypes.includes(name)) status.issueTypes.push(name);
      values.set(id, status);
    }
  }
  return [...values.values()];
}

async function githubLabels(request: TrackerRequest, project: string): Promise<string[]> {
  const [owner = "", repo = ""] = project.split("/");
  if (!GITHUB_REPO_PATTERN.test(project) || repo === "." || repo === "..") {
    throw new AppException("ISSUE_PROJECT_INVALID", "Use a GitHub repository (owner/repo)", 400);
  }
  const labels: string[] = [];
  for (let page = 1; ; page++) {
    const { json } = await request({ method: "GET", path: `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/labels?per_page=100&page=${page}` });
    if (!Array.isArray(json)) invalidAnswer("GitHub did not list repository labels");
    for (const entry of json) {
      const name = isRecord(entry) ? stringOf(entry.name) : "";
      if (ISSUE_LABEL_PATTERN.test(name) && !name.includes("{{")) labels.push(name);
    }
    if (json.length < 100) return labels;
  }
}

export async function stageValues(
  connection: ResolvedConnection, query: StageValuesQuery, send: EgressSender = createEgressSender(),
): Promise<StageValues> {
  const { project = "", owner, number } = query;
  const request = trackerRequester(connection, send, 5_000, undefined, Date.now() + 15_000);
  try {
    if (connection.kind === "jira") {
      if (!PROJECT_KEY.test(project)) throw new AppException("ISSUE_PROJECT_INVALID", "Use a Jira project key", 400);
      const api = connection.deployment === "datacenter" ? 2 : 3;
      const { json } = await request({ method: "GET", path: `/rest/api/${api}/project/${encodeURIComponent(project)}/statuses` });
      return { kind: "jira", statuses: jiraStatuses(json) };
    }
    if (connection.kind === "github") {
      const extra = owner !== undefined || number !== undefined;
      if (extra && (!owner || !/^[a-z0-9][a-z0-9-]{0,38}$/i.test(owner) || !number || !/^[1-9]\d*$/.test(number) ||
        !Number.isSafeInteger(Number(number)) || connection.target.origin !== "https://api.github.com")) {
        throw new AppException("ISSUE_PROJECT_INVALID", "Use a GitHub.com organization and project number", 400);
      }
      const labels = await githubLabels(request, project);
      if (!extra) return { kind: "github", labels };
      return { kind: "github", labels, fields: await projectFields(request, owner!, Number(number)) };
    }
    throw new AppException("CONNECTION_INVALID", "Choose a Jira or GitHub connection", 400);
  } catch (error) {
    if (!(error instanceof TrackerFailure)) throw error;
    // Upstream errors may repeat credentials. Return only the stable failure code.
    throw new AppException(error.code, "Could not list issue stages for this connection", 502);
  }
}
