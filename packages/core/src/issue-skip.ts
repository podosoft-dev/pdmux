/**
 * What `issue.find`'s `skip` block may say about tries and about an issue's age, checked when a definition is saved.
 * `workflow-definition.ts` checks the block's plain numbers; the settings that depend on each
 * other are here.
 */
import { ISSUE_CREATED_BEFORE_ENABLED, ISSUE_SKIP_COUNT_STATUSES } from './issue-tracker.js';

/** The keys of the block that this file checks. */
export const ISSUE_SKIP_CHECKED_KEYS = ['countStatuses', 'resetOnChange', 'createdBefore', 'remember'] as const;

/** A key's field inside the block (empty: the block itself) and what is wrong with it. */
export interface IssueSkipProblem {
	field: string;
	message: string;
}

/** What is wrong with those settings; empty when nothing is. */
export function issueSkipProblems(block: Record<string, unknown>): IssueSkipProblem[] {
	const problems: IssueSkipProblem[] = [];
	const { countStatuses, resetOnChange, createdBefore, maxAttempts } = block;
	if (block.remember !== undefined && block.remember !== 'always') {
		problems.push({ field: 'remember', message: 'Set remember to "always" to keep tries after a run expires, or leave it out' });
	}
	if (countStatuses !== undefined) {
		const known: readonly unknown[] = ISSUE_SKIP_COUNT_STATUSES;
		const listed = `countStatuses lists at least one of ${ISSUE_SKIP_COUNT_STATUSES.join(', ')}, each once`;
		if (!Array.isArray(countStatuses) || countStatuses.length === 0) problems.push({ field: 'countStatuses', message: listed });
		else {
			countStatuses.forEach((status: unknown, index) => {
				if (!known.includes(status) || countStatuses.indexOf(status) !== index) problems.push({ field: `countStatuses[${index}]`, message: listed });
			});
		}
		if (maxAttempts === undefined) problems.push({ field: 'countStatuses', message: 'countStatuses says which runs maxAttempts counts: set maxAttempts, or leave it out' });
	}
	if (resetOnChange !== undefined) {
		if (typeof resetOnChange !== 'boolean') problems.push({ field: 'resetOnChange', message: 'resetOnChange is true or false' });
		if (maxAttempts === undefined) problems.push({ field: 'resetOnChange', message: 'resetOnChange starts the count of maxAttempts again: set maxAttempts, or leave it out' });
	}
	if (createdBefore !== undefined && createdBefore !== ISSUE_CREATED_BEFORE_ENABLED) {
		problems.push({ field: 'createdBefore', message: `createdBefore takes one value, "${ISSUE_CREATED_BEFORE_ENABLED}": pass over the issues made before the workflow was last switched on` });
	}
	return problems;
}
