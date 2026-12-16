/** What an `issue.find` node's settings say together, checked when a definition is saved: what no field can tell on its own. */
import type { IssueSkipProblem } from './issue-skip.js';

/** Whether an `issue.find` only looks: what it finds does not become the run's issue, and nothing holds it. */
export function findOnlyLooks(config: Record<string, unknown>): boolean {
	return config.peek === true;
}

/** ⚠ `stored`: a definition saved before its jql was looked at still loads, and its query goes to the tracker as it always did. */
export function issueFindProblems(config: Record<string, unknown>, stored = false): IssueSkipProblem[] {
	const problems: IssueSkipProblem[] = [];
	if (!stored && typeof config.jql === 'string' && config.jql.includes('{{')) {
		problems.push({ field: 'jql', message: 'jql is not a template: write the query itself. For issues made after the workflow was switched on, use skip.createdBefore' });
	}
	if (findOnlyLooks(config) && config.skip !== undefined) {
		problems.push({ field: 'peek', message: 'peek looks at an issue without taking it, and skip chooses which issue to take: leave one of them out' });
	}
	if (config.recentMinutes !== undefined && !findOnlyLooks(config)) {
		problems.push({ field: 'recentMinutes', message: 'recentMinutes asks whether there is anything new, without taking it: set peek to true beside it' });
	}
	return problems;
}
