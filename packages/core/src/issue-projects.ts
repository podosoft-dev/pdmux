/**
 * `issue.find`'s `projects`: the repositories (or Jira projects) one find goes round, each with what a later step needs to work
 * in it. What a saved definition may write is checked here, and `issueProjects` is the one place that reads it.
 */
import { ISSUE_PROJECT_PATTERN } from './issue-tracker.js';
import { textLength } from './workflow-task.js';

/** How a finished change goes in: straight to the base branch, or as a pull request a person merges. */
export const ISSUE_PROJECT_LANDS = ['base', 'pr'] as const;
export type IssueProjectLand = (typeof ISSUE_PROJECT_LANDS)[number];

/** `base` and `check` in characters. */
export const ISSUE_PROJECT_LIMITS = { projects: 50, base: 200, check: 1_000 } as const;

/** A branch as git takes one, in the parts a definition can get wrong: https://git-scm.com/docs/git-check-ref-format */
const BASE_PATTERN = /^(?![-/.])(?!.*(?:\.\.|\/\/|\/\.|@\{|\{\{|\.lock(?:\/|$)))[^\x00-\x20\x7f~^:?*[\\]+(?<![/.])$/;
/** A command may take several lines; no other control character belongs in one. */
const CHECK_PATTERN = /^[^\x00-\x08\x0b-\x1f\x7f]*$/;

/** What a find says of the repository it chose (`nodes.<id>.output.repository`). */
export interface IssueRepository {
	project: string;
	base: string;
	/** The command that must pass before a change goes in; "" when there is none. */
	check: string;
	land: IssueProjectLand;
}

export interface IssueProject extends IssueRepository {
	enabled: boolean;
}

/** Why a find did not read one repository: `code` is a step's failure code, `status` the tracker's answer when there was one. */
export interface IssueProjectError {
	project: string;
	code: string;
	status: number | null;
}

export interface IssueProjectProblem {
	/** Inside `projects`: `[2].check`, or empty for the list itself. */
	at: string;
	code: 'FIELD_INVALID' | 'FIELD_REQUIRED' | 'UNKNOWN_FIELD' | 'ISSUE_PROJECTS_EMPTY' | 'ISSUE_PROJECTS_TOO_MANY' | 'ISSUE_PROJECT_DUPLICATE' | 'ISSUE_PROJECT_CHECK_REQUIRED';
	message: string;
	over?: { count: number; limit: number };
}

const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Whether there is a command to run: one of nothing but spaces is none. */
function hasCheck(check: unknown): check is string {
	return typeof check === 'string' && check.trim() !== '';
}

/**
 * How a row's changes go in. ⚠ WITHOUT A `land` OF ITS OWN IT FOLLOWS `check`: what a command checks goes to the base branch, and
 * what nothing checks waits for a person. The default is worked out when it is read and never written into the definition.
 */
export function issueProjectLand(row: { check?: unknown; land?: unknown }): IssueProjectLand {
	return row.land === 'base' || row.land === 'pr' ? row.land : hasCheck(row.check) ? 'base' : 'pr';
}

/** A checked node's repositories with their defaults filled in, or null for a node without the list. */
export function issueProjects(config: Record<string, unknown>): IssueProject[] | null {
	if (!Array.isArray(config.projects)) return null;
	return config.projects.filter(record).map((row) => ({
		project: String(row.project),
		base: String(row.base),
		check: hasCheck(row.check) ? row.check : '',
		land: issueProjectLand(row),
		enabled: row.enabled !== false,
	}));
}

/** The project an issue's key names: `owner/repo` of `owner/repo#12`, `OPS` of `OPS-12`. */
export function projectOfIssueKey(key: string): string {
	return key.includes('#') ? key.slice(0, key.lastIndexOf('#')) : key.replace(/-\d+$/, '');
}

/** Whether two names are one project: GitHub compares them without case, and a Jira key has none. */
export function sameIssueProject(a: string, b: string): boolean {
	return a.toLowerCase() === b.toLowerCase();
}

function rowProblems(row: Record<string, unknown>, at: string): IssueProjectProblem[] {
	const problems: IssueProjectProblem[] = [];
	const add = (field: string, code: IssueProjectProblem['code'], message: string): void => void problems.push({ at: `${at}.${field}`, code, message });
	for (const key of Object.keys(row)) if (!['project', 'base', 'check', 'land', 'enabled'].includes(key)) add(key, 'UNKNOWN_FIELD', `Unknown field ${key}`);
	if (row.project === undefined) add('project', 'FIELD_REQUIRED', 'project is required');
	else if (typeof row.project !== 'string' || !ISSUE_PROJECT_PATTERN.test(row.project) || /\/\.{1,2}$/.test(row.project)) add('project', 'FIELD_INVALID', 'project is owner/repo on GitHub or a project key on Jira');
	if (row.base === undefined) add('base', 'FIELD_REQUIRED', 'base is required: the branch the work starts from');
	else if (typeof row.base !== 'string' || row.base.length > ISSUE_PROJECT_LIMITS.base || !BASE_PATTERN.test(row.base)) add('base', 'FIELD_INVALID', `base is the name of a branch, at most ${ISSUE_PROJECT_LIMITS.base} characters, and not a template`);
	if (row.check !== undefined && (typeof row.check !== 'string' || textLength(row.check) > ISSUE_PROJECT_LIMITS.check || !CHECK_PATTERN.test(row.check))) {
		add('check', 'FIELD_INVALID', `check is a command of at most ${ISSUE_PROJECT_LIMITS.check} characters`);
	}
	if (row.land !== undefined && row.land !== 'base' && row.land !== 'pr') add('land', 'FIELD_INVALID', `land must be one of ${ISSUE_PROJECT_LANDS.join(', ')}`);
	if (row.land === 'base' && !hasCheck(row.check)) add('check', 'ISSUE_PROJECT_CHECK_REQUIRED', 'land base puts changes on the base branch without a person: name the check that must pass first, or use land pr');
	if (row.enabled !== undefined && typeof row.enabled !== 'boolean') add('enabled', 'FIELD_INVALID', 'enabled must be true or false');
	return problems;
}

/** What is wrong with a `projects` list; empty when nothing is. */
export function issueProjectsProblems(value: unknown): IssueProjectProblem[] {
	const limit = ISSUE_PROJECT_LIMITS.projects;
	if (!Array.isArray(value)) return [{ at: '', code: 'FIELD_INVALID', message: 'projects is a list of { project, base, check, land, enabled }' }];
	if (value.length === 0) return [{ at: '', code: 'ISSUE_PROJECTS_EMPTY', message: 'projects names at least one repository or project' }];
	if (value.length > limit) {
		return [{ at: '', code: 'ISSUE_PROJECTS_TOO_MANY', message: `projects names at most ${limit}; this one has ${value.length}`, over: { count: value.length, limit } }];
	}
	const seen = new Set<string>();
	return value.flatMap((row: unknown, index): IssueProjectProblem[] => {
		const at = `[${index}]`;
		if (!record(row)) return [{ at, code: 'FIELD_INVALID', message: 'A row is { project, base, check, land, enabled }' }];
		const problems = rowProblems(row, at);
		if (typeof row.project !== 'string') return problems;
		const name = row.project.toLowerCase();
		if (seen.has(name)) problems.push({ at: `${at}.project`, code: 'ISSUE_PROJECT_DUPLICATE', message: `${row.project} is in the list twice` });
		seen.add(name);
		return problems;
	});
}
