/**
 * Organization projects, REST 2026-03-10. Fields must be requested by id or GitHub only includes the title.
 * https://docs.github.com/en/rest/projects/items
 * https://docs.github.com/en/rest/projects/fields
 */
import type { IssueProjectStatus, IssueStage } from "@pdmux/core";
import { invalidAnswer } from "./stage-guards";
import { isRecord, stringOf, TrackerFailure, type TrackerRequest } from "./tracker";

export interface ProjectField {
  id: number;
  name: string;
  options: { id: string; name: string }[];
}

export function projectPath(owner: string, number: number): string {
  if (!/^[a-z0-9][a-z0-9-]{0,38}$/i.test(owner) || !Number.isSafeInteger(number) || number <= 0) {
    throw new TrackerFailure("ISSUE_PROJECT_INVALID", "Use a GitHub organization and a positive project number", "never");
  }
  return `/orgs/${encodeURIComponent(owner.toLowerCase())}/projectsV2/${number}`;
}

async function* pages(request: TrackerRequest, path: string): AsyncGenerator<Record<string, unknown>> {
  let after: string | undefined;
  const visited = new Set<string>();
  do {
    const answer = await request({ method: "GET", projectV2: true, path: path + (after ? `&after=${encodeURIComponent(after)}` : "") });
    if (!Array.isArray(answer.json)) invalidAnswer("GitHub did not return a page of the project");
    for (const item of answer.json) {
      if (!isRecord(item)) invalidAnswer("GitHub returned an invalid project entry");
      yield item;
    }
    if (answer.after && visited.has(answer.after)) invalidAnswer("GitHub repeated a project page");
    if (answer.after) visited.add(answer.after);
    after = answer.after;
  } while (after);
}

export async function projectFields(request: TrackerRequest, owner: string, number: number): Promise<ProjectField[]> {
  const result: ProjectField[] = [];
  for await (const entry of pages(request, `${projectPath(owner, number)}/fields?per_page=100`)) {
    if (entry.data_type !== "single_select") continue;
    if (typeof entry.id !== "number" || !Number.isSafeInteger(entry.id) || !Array.isArray(entry.options)) invalidAnswer("GitHub did not list project field options");
    const options = entry.options.filter(isRecord).map((item) => ({
      id: stringOf(item.id), name: stringOf(isRecord(item.name) ? item.name.raw : item.name),
    }));
    result.push({ id: entry.id, name: stringOf(entry.name), options });
  }
  return result;
}

interface Item {
  path: string;
  fields: Map<number, string>;
}

export interface ProjectValues {
  byStage: Map<string, string>;
  items: Map<string, Item>;
}

function itemOf(row: Record<string, unknown>, base: string): Item {
  if (typeof row.id !== "number" || !Number.isSafeInteger(row.id) || !Array.isArray(row.fields)) invalidAnswer("GitHub did not identify a project item and its fields");
  const fields = new Map<number, string>();
  for (const field of row.fields) {
    if (!isRecord(field) || typeof field.id !== "number") invalidAnswer("GitHub did not identify a project field");
    if (field.data_type !== "single_select" || field.value == null) continue;
    const id = isRecord(field.value) ? stringOf(field.value.id) : "";
    if (!id) invalidAnswer("GitHub did not identify a project option");
    fields.set(field.id, id);
  }
  return { path: `${base}/items/${row.id}`, fields };
}

/** Read each project once for this issue, even when several stages use the same field. */
export async function projectValues(
  request: TrackerRequest, stages: readonly IssueStage[], repository: string, issueId: unknown, webOrigin: string | null,
): Promise<ProjectValues> {
  const lookups = new Map<string, Set<number>>();
  const items = new Map<string, Item>();
  const byStage = new Map<string, string>();
  for (const { github } of stages) {
    const p = github?.project;
    if (!p) continue;
    if (webOrigin && webOrigin !== "https://github.com") throw new TrackerFailure("STAGE_NOT_MAPPED", "Project stages need GitHub.com", "never");
    if (typeof issueId !== "number" || !Number.isSafeInteger(issueId)) invalidAnswer("GitHub did not identify the issue");
    const base = projectPath(p.owner, p.number);
    const fields = lookups.get(base) ?? new Set<number>();
    fields.add(p.fieldId);
    lookups.set(base, fields);
  }
  for (const [base, fields] of lookups) {
    const query = encodeURIComponent(`repo:${repository} is:issue`);
    for await (const row of pages(request, `${base}/items?q=${query}&fields=${[...fields].join(",")}&per_page=100`)) {
      if (row.content_type !== "Issue" || row.archived_at || !isRecord(row.content) || row.content.id !== issueId) continue;
      items.set(base, itemOf(row, base));
      break;
    }
  }
  for (const { id, github } of stages) {
    const p = github?.project;
    if (!p) continue;
    const value = items.get(projectPath(p.owner, p.number))?.fields.get(p.fieldId);
    if (value) byStage.set(id, value);
  }
  return { items, byStage };
}

/** Never add an issue to a project. Change only a field used by the old or new stage. */
export async function changeProject(
  request: TrackerRequest, values: ProjectValues, from: IssueProjectStatus | undefined, to: IssueProjectStatus | undefined,
): Promise<void> {
  const old = from && values.items.get(projectPath(from.owner, from.number));
  const next = to && values.items.get(projectPath(to.owner, to.number));
  const sameItem = old && old === next;
  const changes: { id: number; value: string | null }[] = [];
  if (to) {
    if (!next) throw new TrackerFailure("STAGE_NOT_IN_PROJECT", "This issue is not in the selected GitHub project", "never");
    if (next.fields.get(to.fieldId) !== to.optionId) changes.push({ id: to.fieldId, value: to.optionId });
  }
  const clear = old && from && (!sameItem || from.fieldId !== to?.fieldId) ? { id: from.fieldId, value: null } : null;
  if (sameItem && clear) changes.push(clear);
  if (next && changes.length) await request({ method: "PATCH", projectV2: true, path: next.path, body: { fields: changes } });
  if (old && clear && !sameItem) await request({ method: "PATCH", projectV2: true, path: old.path, body: { fields: [clear] } });
}
