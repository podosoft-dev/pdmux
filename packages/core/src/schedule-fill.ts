/**
 * `fill` of a `trigger.schedule`: one firing starts runs one after another, each once the run before it has its issue and its
 * session, until no issue or no place is left. What it needs is checked when a definition is saved: without it a firing would
 * have nothing to stop at.
 */
import { findOnlyLooks } from './issue-find.js';
import { workflowGroup } from './workflow-concurrency.js';
import type { WorkflowDefinition, WorkflowNode } from './workflow-definition.js';

export interface ScheduleFillProblem {
	code: 'SCHEDULE_FILL_NEEDS_LIMIT' | 'SCHEDULE_FILL_NEEDS_FIND' | 'SCHEDULE_FILL_EXCLUSIVE';
	message: string;
}

/** Whether the definition's schedule goes on until its places are taken. */
export function scheduleFills(definition: Pick<WorkflowDefinition, 'nodes'>): boolean {
	return definition.nodes.some((node) => node.type === 'trigger.schedule' && node.config.fill === true);
}

/** Whether a step takes an issue that no other run then takes: the next run of the firing finds another one. */
function takesIssue({ type, config }: WorkflowNode): boolean {
	if (type !== 'issue.find' || findOnlyLooks(config)) return false;
	const { held } = (config.skip ?? {}) as { held?: unknown };
	return held === 'workflow' || held === 'any';
}

/** What keeps the schedule of `definition` from going on by itself; empty for one that does not ask for it. */
export function scheduleFillProblems(definition: Pick<WorkflowDefinition, 'nodes' | 'concurrency'>): ScheduleFillProblem[] {
	if (!scheduleFills(definition)) return [];
	const problems: ScheduleFillProblem[] = [];
	if (definition.concurrency?.maxRuns === undefined) {
		problems.push({ code: 'SCHEDULE_FILL_NEEDS_LIMIT', message: 'fill needs concurrency.maxRuns: how many runs of this workflow go at once' });
	}
	if (!definition.nodes.some(takesIssue)) {
		problems.push({ code: 'SCHEDULE_FILL_NEEDS_FIND', message: 'fill needs an issue.find that takes its issue: one without peek, whose skip.held is workflow or any' });
	}
	if (workflowGroup(definition)?.mode === 'exclusive') {
		problems.push({ code: 'SCHEDULE_FILL_EXCLUSIVE', message: 'fill starts runs beside each other, and an exclusive group lets one go at a time: use mode shared, or leave fill out' });
	}
	return problems;
}
