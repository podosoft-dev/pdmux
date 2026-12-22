import { ISSUE_LABEL_PATTERN } from './issue-tracker.js';

export const ISSUE_STAGE_ID = /^[a-z][a-z0-9-]{0,31}$/;
export const GIVE_BACK_ENDS = ['failed', 'cancelled', 'handed-over'] as const;
export type GiveBackEnd = (typeof GIVE_BACK_ENDS)[number];

export interface IssueProjectStatus {
	owner: string;
	number: number;
	fieldId: number;
	optionId: string;
}

export interface IssueStage {
	id: string;
	label?: string;
	peopleOnly?: boolean;
	jira?: { statuses: string[] };
	github?: { state: 'open' | 'closed'; label?: string; project?: IssueProjectStatus };
}

type Report = (path: string, code: string, message: string) => void;
function record(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function only(value: Record<string, unknown>, fields: string[]): boolean {
	return Object.keys(value).every((key) => fields.includes(key));
}
function positive(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
function project(value: unknown): value is IssueProjectStatus {
	return record(value) && only(value, ['owner', 'number', 'fieldId', 'optionId']) &&
		typeof value.owner === 'string' && /^[a-z0-9][a-z0-9-]{0,38}$/i.test(value.owner) &&
		positive(value.number) && positive(value.fieldId) && typeof value.optionId === 'string' && /^[a-z0-9_-]{1,128}$/i.test(value.optionId);
}

function stage(value: unknown): value is IssueStage {
	if (!record(value) || !only(value, ['id', 'label', 'peopleOnly', 'jira', 'github'])) return false;
	const { id, label, peopleOnly, jira, github } = value;
	if (typeof id !== 'string' || !ISSUE_STAGE_ID.test(id) || (peopleOnly !== undefined && typeof peopleOnly !== 'boolean')) return false;
	if (label !== undefined && (typeof label !== 'string' || !label.trim() || label.length > 200 || /[\r\n]/.test(label))) return false;
	if (jira === undefined && github === undefined) return false;
	if (jira !== undefined) {
		if (!record(jira) || !only(jira, ['statuses']) || !Array.isArray(jira.statuses) || !jira.statuses.length) return false;
		if (!jira.statuses.every((status: unknown) => typeof status === 'string' && /^\d{1,32}$/.test(status))) return false;
	}
	if (github !== undefined) {
		if (!record(github) || !only(github, ['state', 'label', 'project']) || (github.state !== 'open' && github.state !== 'closed')) return false;
		if (github.label !== undefined && (typeof github.label !== 'string' || !ISSUE_LABEL_PATTERN.test(github.label) || github.label.includes('{{'))) return false;
		if (github.project !== undefined && (github.label !== undefined || !project(github.project))) return false;
	}
	return true;
}

/** A stage is named by the workflow. Multiple Jira statuses may lead to it, but no status may lead to two stages. */
export function parseIssueStages(value: unknown, report: Report): IssueStage[] {
	const stages: IssueStage[] = [];
	if (value === undefined) return stages;
	if (!Array.isArray(value)) {
		report('issues.stages', 'FIELD_INVALID', 'stages must be a list of named tracker mappings');
		return stages;
	}
	const seen = new Set<string>();
	value.forEach((item: unknown, i) => {
		const path = 'issues.stages[' + i + ']';
		if (!stage(item)) {
			report(path, 'FIELD_INVALID', 'Use a stage id and at least one Jira status or GitHub state, label or project option');
			return;
		}
		const keys = ['id:' + item.id, ...(item.jira?.statuses ?? []).map((id) => 'jira:' + id)];
		const gh = item.github;
		if (gh?.project) {
			const p = gh.project;
			keys.push(['project', p.owner.toLowerCase(), p.number, p.fieldId, p.optionId].join(':'));
		} else if (gh) {
			keys.push('github:' + gh.state + ':' + (gh.label?.toLowerCase() ?? ''));
		}
		for (const key of keys) {
			if (seen.has(key)) report(path, 'STAGES_OVERLAP', 'This stage id or tracker value already has a stage');
			seen.add(key);
		}
		stages.push(item);
	});
	return stages;
}

/** Exclude other stage labels from the plain state. An ambiguous issue cannot be moved automatically. */
export function githubIssueStage(stages: readonly IssueStage[], state: string, labels: readonly string[], options: ReadonlyMap<string, string> = new Map()): IssueStage | undefined {
	const present = new Set(labels.map((label) => label.toLowerCase()));
	const mapped = stages.filter(({ github }) => github?.state === state);
	const matches = mapped.filter(({ github, id }) => {
		if (github?.project) return options.get(id) === github.project.optionId;
		return github?.label && present.has(github.label.toLowerCase());
	});
	if (matches.length > 0) return matches.length === 1 ? matches[0] : undefined;
	return mapped.find(({ github }) => !github?.label && !github?.project);
}

export function giveBackOn(value: unknown): GiveBackEnd[] {
	if (value === true) return ['failed', 'cancelled'];
	return Array.isArray(value) ? GIVE_BACK_ENDS.filter((end) => value.includes(end)) : [];
}

/** Also used immediately before sending, after rendering templates and resolving Jira transitions. */
export function peopleOnlyUpdate(stages: readonly IssueStage[], status: unknown, add: unknown, remove: unknown, kind?: 'jira' | 'github'): boolean {
	const target = typeof status === 'string' ? status.toLowerCase() : '';
	const has = (labels: unknown, label: string): boolean => Array.isArray(labels) && labels.some((v: unknown) => typeof v === 'string' && v.toLowerCase() === label.toLowerCase());
	return stages.some(({ peopleOnly, jira, github }) => {
		if (!peopleOnly) return false;
		if (kind !== 'github' && jira?.statuses.includes(target)) return true;
		if (kind === 'jira' || !github) return false;
		if (github.label) return has(add, github.label);
		if (github.project) return false;
		if (target.split(':')[0] === github.state) return true;
		return stages.some((s) => s.github?.state === github.state && s.github.label && has(remove, s.github.label));
	});
}

export function checkStageSettings(
	stages: readonly IssueStage[], type: string, config: Record<string, unknown>, cleanup: boolean, hasGiveBack: boolean, report: Report,
): void {
	const byId = new Map(stages.map((s) => [s.id, s]));
	const check = (field: string, value: unknown, writing: boolean): void => {
		if (!Array.isArray(value) || !value.length) {
			report(field, 'FIELD_INVALID', 'Choose at least one stage');
			return;
		}
		for (const id of value) {
			const current = byId.get(id);
			if (!current) report(field, 'STAGE_UNKNOWN', 'Choose a stage defined by this workflow');
			else if (writing && current.peopleOnly) report(field, 'STAGE_PEOPLE_ONLY', 'Only a person may move an issue into or out of this stage');
		}
	};
	if (type === 'issue.move') {
		if (typeof config.to === 'string' && config.to.includes('{{')) {
			if (!stages.some((stage) => !stage.peopleOnly)) report('to', 'STAGE_UNKNOWN', 'Define a stage that allows automatic moves');
		} else if (config.to !== undefined) check('to', [config.to], true);
		if (config.from !== undefined) check('from', config.from, true);
		const back = config.giveBack;
		if (back !== undefined && (cleanup || !(back === true || (Array.isArray(back) && back.length && giveBackOn(back).length === back.length)))) {
			report('giveBack', 'FIELD_INVALID', 'Give back on failed, cancelled or handed-over, outside clean-up');
		}
	}
	if (type === 'issue.update' && peopleOnlyUpdate(stages, config.status, config.addLabels, config.removeLabels)) {
		report('status', 'STAGE_PEOPLE_ONLY', 'Only a person may move an issue into this stage');
	}
	if (type !== 'issue.find') return;
	if (config.stage !== undefined) check('stage', config.stage, false);
	if (config.count === true && config.peek !== true) report('count', 'FIELD_INVALID', 'Set peek to true when counting issues');
	const skip = record(config.skip) ? config.skip : {};
	if (hasGiveBack && config.peek !== true && !positive(skip.maxAttempts)) report('skip', 'GIVE_BACK_NO_LIMIT', 'Set maxAttempts when issues can be given back');
	const reopen = config.reopen;
	if (reopen !== undefined) {
		if (!record(reopen) || !only(reopen, ['stages', 'quietMinutes']) || !Number.isInteger(reopen.quietMinutes) ||
			Number(reopen.quietMinutes) < 0 || config.peek === true || !skip.held || skip.held === 'off') {
			report('reopen', 'FIELD_INVALID', 'Choose stages and a quiet time, skip held issues and leave peek off');
		} else check('reopen.stages', reopen.stages, false);
	}
}
