/**
 * The editor's side of `issue.find`'s list of repositories (`projects`): how a row changes as a person edits it, and which of the
 * parser's problems sits on which box. What a row may hold and how it lands without saying so are `@pdmux/core`'s
 * (`issue-projects.ts`); nothing here decides whether a definition can be saved.
 */
import { issueProjectLand, type HttpConnectionKind, type IssueProjectLand, type WorkflowIssue } from "@pdmux/core";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import { issueText } from "./node-form";

type Copy = Messages["workflows"];
type Config = Record<string, unknown>;
/** As the definition has it: what the editor does not know is kept. */
export type ProjectRow = Record<string, unknown>;
export type ProjectPart = "project" | "base" | "check" | "land" | "enabled";

/** The branch a new row starts with. */
const NEW_BASE = "main";
/** With more rows than this the list can be narrowed by name. */
export const PROJECTS_FILTER_FROM = 10;
const PARTS: readonly string[] = ["project", "base", "check", "land", "enabled"];

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const isRow = (value: unknown): value is ProjectRow => typeof value === "object" && value !== null && !Array.isArray(value);

export function projectRowsOf(value: unknown): ProjectRow[] {
  return Array.isArray(value) ? value.map((row: unknown) => (isRow(row) ? row : {})) : [];
}

export function newProjectRow(project = ""): ProjectRow {
  return { project, base: NEW_BASE };
}

/** Whether a check stands in the row, by the rule that decides how a row lands when it does not say. */
export function hasCheck(row: ProjectRow): boolean {
  return issueProjectLand({ check: row.check }) === "base";
}

/**
 * A row after one of its boxes changed. `land` is written only where a person chose otherwise than the row would do by itself:
 * a pull request in spite of a check. So a check that is written, emptied and written again moves the row with it, and the
 * choice of a pull request stays whatever becomes of the check.
 */
export function withRowPart(row: ProjectRow, part: ProjectPart, value: string | boolean): ProjectRow {
  const next: ProjectRow = { ...row };
  if (part === "enabled") {
    if (value === false) next.enabled = false;
    else delete next.enabled;
  } else if (part === "land") {
    if (value === "pr" && hasCheck(row)) next.land = "pr";
    else delete next.land;
  } else if (part === "check") {
    if (text(value).trim() === "") delete next.check;
    else next.check = value;
    if (!hasCheck(next) && next.land === "base") delete next.land;
  } else next[part] = text(value).trim();
  return Object.fromEntries([...PARTS, ...Object.keys(next).filter((key) => !PARTS.includes(key))].filter((key) => next[key] !== undefined).map((key) => [key, next[key]]));
}

/** The config with `name` in the place `project` or `projects` had, so that going back and forth leaves the draft as it was saved. */
function inPlace(config: Config, name: "project" | "projects", value: unknown): Config {
  const entries = Object.entries(config);
  const at = entries.findIndex(([key]) => key === "project" || key === "projects");
  const others = entries.filter(([key]) => key !== "project" && key !== "projects");
  if (value !== undefined) others.splice(at < 0 ? others.length : at, 0, [name, value]);
  return Object.fromEntries(others);
}

/** ⚠ An empty list is written as one: left out, the step would look everywhere its connection reaches. */
export function withProjectRows(config: Config, rows: readonly ProjectRow[]): Config {
  return inPlace(config, "projects", rows);
}

/** One repository becomes the first row of a list; `kept` is the list that was there before the person changed over to one. */
export function toSeveral(config: Config, kept: readonly ProjectRow[] = []): Config {
  const project = text(config.project);
  const [first, ...rest] = kept;
  if (first) return withProjectRows(config, [text(first.project) === project ? first : withRowPart(first, "project", project), ...rest]);
  return withProjectRows(config, project ? [newProjectRow(project)] : []);
}

/** A list becomes the one repository its first row names. */
export function toOne(config: Config): Config {
  return inPlace(config, "project", text(projectRowsOf(config.projects)[0]?.project) || undefined);
}

/** The repositories a find looks at: the rows that are on, or its one project. */
export function lookedAt(config: Config | undefined): string[] {
  if (config?.projects === undefined) return [text(config?.project)].filter(Boolean);
  return projectRowsOf(config.projects).filter((row) => row.enabled !== false).map((row) => text(row.project)).filter(Boolean);
}

/** For the step's card: the repository, or how many when there are several. */
export function lookedAtSummary(config: Config, copy: Copy): string {
  if (config.projects === undefined) return text(config.project);
  const names = lookedAt(config);
  return names.length === 1 ? names[0]! : fmt(copy.issueProjects.summary, { count: names.length });
}

/** The rows a name leaves, by their place in the list. The one that is open stays: its own name may be what is being typed. */
export function rowsNamed(rows: readonly ProjectRow[], name: string, open: number | null): number[] {
  const wanted = name.trim().toLowerCase();
  return rows.flatMap((row, index) => (index === open || text(row.project).toLowerCase().includes(wanted) ? [index] : []));
}

export function landWords(row: { base?: unknown; check?: unknown; land?: unknown }, copy: Copy): string {
  const words = copy.issueProjects;
  const land: IssueProjectLand = issueProjectLand(row);
  return land === "base" ? fmt(words.landsBase, { branch: text(row.base) || words.base }) : words.landPr;
}

/** Whether a problem is about the list as a whole, not one of its rows. */
export function isProjectListIssue(issue: Pick<WorkflowIssue, "path">): boolean {
  return !/\.config\.projects\[/.test(issue.path);
}

export interface RowProblem {
  /** The box it sits under; null for the row itself. */
  part: ProjectPart | null;
  text: string;
}

/** The parser's problems of row `index`, in sentences: what a name or a branch has to look like instead of "not valid". */
export function rowProblems(issues: readonly Pick<WorkflowIssue, "code" | "path">[], index: number, row: ProjectRow, kind: HttpConnectionKind | undefined, copy: Copy): RowProblem[] {
  const at = `.config.projects[${index}]`;
  const wrong = copy.issueProjects.wrong;
  return issues.flatMap((issue): RowProblem[] => {
    const start = issue.path.indexOf(at);
    if (start < 0) return [];
    const named = issue.path.slice(start + at.length + 1);
    const part = PARTS.includes(named) ? (named as ProjectPart) : null;
    if (issue.code !== "FIELD_INVALID" && issue.code !== "FIELD_REQUIRED") return [{ part, text: issueText(issue, copy) }];
    if (part === "project") return [{ part, text: kind === "jira" ? wrong.key : wrong.project }];
    if (part === "base") return [{ part, text: text(row.base) === "" ? wrong.baseMissing : wrong.base }];
    if (part === "check") return [{ part, text: wrong.check }];
    return [{ part, text: issueText(issue, copy) }];
  });
}
