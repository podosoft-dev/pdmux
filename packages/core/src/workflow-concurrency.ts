/**
 * How many runs of a workflow go together, and which other workflows it may not run beside: the definition's
 * `concurrency`. `maxRuns` counts one workflow's runs. `group` names a lock the runs of every workflow of the
 * organization that names it share: `shared` runs go together, an `exclusive` one alone.
 */

export const WORKFLOW_GROUP_MODES = ['exclusive', 'shared'] as const;
export type WorkflowGroupMode = (typeof WORKFLOW_GROUP_MODES)[number];

export interface WorkflowConcurrency {
	/** 1 to 100; absent, the workflow has no limit of its own. */
	maxRuns?: number;
	/** The lock's name, the same text in every workflow that shares it. */
	group?: string;
	/** With `group`, and then always there. */
	mode?: WorkflowGroupMode;
	/** How long a run waits for the group before it ends, in minutes; 0 does not wait. */
	waitMinutes?: number;
	/** How long a run waits before somebody is told, once, in minutes. */
	noticeMinutes?: number;
}

export const CONCURRENCY_LIMITS = {
	maxRuns: 100,
	/** A week. */
	waitMinutes: 10_080,
	noticeMinutesMin: 10,
} as const;

/** A day: what a run waits for its group when the workflow does not say. */
export const GROUP_WAIT_MINUTES = 1_440;
/** Four hours: when somebody is told of a run still waiting, when the workflow does not say. */
export const GROUP_NOTICE_MINUTES = 240;

export const CONCURRENCY_KEYS = ['maxRuns', 'group', 'mode', 'waitMinutes', 'noticeMinutes'] as const;

/** A group's name: lower-case letters, digits and hyphens, from a letter, at most 48. */
const GROUP_PATTERN = /^[a-z][a-z0-9-]{0,47}$/;

export function validGroupName(value: unknown): value is string {
	return typeof value === 'string' && GROUP_PATTERN.test(value);
}

function whole(value: unknown, min: number, max: number): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/**
 * Reads a definition's `concurrency`; every problem goes to `add`, at the key it is about. Undefined when there is
 * any. The caller refuses unknown keys.
 */
export function parseConcurrency(raw: unknown, add: (path: string, code: string, message: string) => void): WorkflowConcurrency | undefined {
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
		add('concurrency', 'FIELD_INVALID', `concurrency is { maxRuns: 1..${CONCURRENCY_LIMITS.maxRuns} }, { group, mode }, or both`);
		return undefined;
	}
	const value = raw as Record<string, unknown>;
	let ok = true;
	const refuse = (path: string, code: string, message: string): void => {
		ok = false;
		add(path, code, message);
	};
	if (value.maxRuns === undefined && value.group === undefined) {
		refuse('concurrency', 'FIELD_INVALID', `concurrency names maxRuns (1..${CONCURRENCY_LIMITS.maxRuns}), a group, or both`);
	}
	if (value.maxRuns !== undefined && !whole(value.maxRuns, 1, CONCURRENCY_LIMITS.maxRuns)) {
		refuse('concurrency.maxRuns', 'FIELD_INVALID', `maxRuns is a whole number from 1 to ${CONCURRENCY_LIMITS.maxRuns}`);
	}
	if (value.group === undefined) {
		for (const key of ['mode', 'waitMinutes', 'noticeMinutes'] as const) {
			if (value[key] !== undefined) refuse(`concurrency.${key}`, 'CONCURRENCY_GROUP_REQUIRED', `${key} says how runs share a group: name the group too`);
		}
	} else {
		if (!validGroupName(value.group)) refuse('concurrency.group', 'FIELD_INVALID', 'A group is lower-case letters, digits and hyphens, starting with a letter, at most 48');
		if (value.mode === undefined) refuse('concurrency.mode', 'CONCURRENCY_MODE_REQUIRED', 'Say how the runs use the group: exclusive (alone) or shared (together)');
		else if (!(WORKFLOW_GROUP_MODES as readonly unknown[]).includes(value.mode)) refuse('concurrency.mode', 'FIELD_INVALID', `mode is one of ${WORKFLOW_GROUP_MODES.join(', ')}`);
		if (value.waitMinutes !== undefined && !whole(value.waitMinutes, 0, CONCURRENCY_LIMITS.waitMinutes)) {
			refuse('concurrency.waitMinutes', 'FIELD_INVALID', `waitMinutes is a whole number from 0 to ${CONCURRENCY_LIMITS.waitMinutes}; 0 does not wait`);
		}
		if (value.noticeMinutes !== undefined && !whole(value.noticeMinutes, CONCURRENCY_LIMITS.noticeMinutesMin, CONCURRENCY_LIMITS.waitMinutes)) {
			refuse('concurrency.noticeMinutes', 'FIELD_INVALID', `noticeMinutes is a whole number from ${CONCURRENCY_LIMITS.noticeMinutesMin} to ${CONCURRENCY_LIMITS.waitMinutes}`);
		}
	}
	if (!ok) return undefined;
	const out: Record<string, unknown> = {};
	for (const key of CONCURRENCY_KEYS) if (value[key] !== undefined) out[key] = value[key];
	return out as WorkflowConcurrency;
}

/** What a definition says about its group, with the defaults filled in; null when it names none. */
export interface WorkflowGroup {
	name: string;
	mode: WorkflowGroupMode;
	waitMinutes: number;
	noticeMinutes: number;
}

export function workflowGroup(definition: { concurrency?: WorkflowConcurrency }): WorkflowGroup | null {
	const { group, mode, waitMinutes, noticeMinutes } = definition.concurrency ?? {};
	if (group === undefined || mode === undefined) return null;
	return { name: group, mode, waitMinutes: waitMinutes ?? GROUP_WAIT_MINUTES, noticeMinutes: noticeMinutes ?? GROUP_NOTICE_MINUTES };
}
