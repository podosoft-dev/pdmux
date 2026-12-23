/** What an `issue.find` node's settings say together, checked when a definition is saved: what no field can tell on its own. */
import type { IssueSkipProblem } from './issue-skip.js';

/** Whether an `issue.find` only looks: what it finds does not become the run's issue, and nothing holds it. */
export function findOnlyLooks(config: Record<string, unknown>): boolean {
	return config.peek === true;
}

/** What is wrong with one setting; `code` where the plain `FIELD_INVALID` would not say what to do about it. */
export interface IssueFindProblem extends IssueSkipProblem {
	code?: 'ISSUE_LABELS_CONTRADICT' | 'ISSUE_LABEL_NOT_TEMPLATE' | 'ISSUE_PROJECT_TWICE';
}

/** The first label both lists name, compared without case as GitHub compares them. */
function askedAndLeftOut(labels: unknown, withoutLabels: unknown): string | undefined {
	if (!Array.isArray(labels) || !Array.isArray(withoutLabels)) return undefined;
	const asked = new Set(labels.map((label) => String(label).toLowerCase()));
	return withoutLabels.map(String).find((label) => asked.has(label.toLowerCase()));
}

/** ⚠ `stored`: a definition saved before its jql was looked at still loads, and its query goes to the tracker as it always did. */
export function issueFindProblems(config: Record<string, unknown>, stored = false): IssueFindProblem[] {
	const problems: IssueFindProblem[] = [];
	if (config.project !== undefined && config.projects !== undefined) {
		problems.push({ field: 'projects', code: 'ISSUE_PROJECT_TWICE', message: 'project names one place to look and projects a list: leave one of them out' });
	}
	if (!stored && typeof config.jql === 'string' && config.jql.includes('{{')) {
		problems.push({ field: 'jql', message: 'jql is not a template: write the query itself. For issues made after the workflow was switched on, use skip.createdBefore' });
	}
	for (const field of ['lastCommentBy', 'quietMinutes', 'state'] as const) {
		if (config[field] !== undefined && config.recentMinutes !== undefined) {
			problems.push({ field, message: `${field} reads ${field === 'state' ? 'what is remembered of each issue' : "each issue's last comment"}, and recentMinutes asks what is new without reading any: leave one of them out` });
		}
	}
	if (findOnlyLooks(config) && config.skip !== undefined) {
		problems.push({ field: 'peek', message: 'peek looks at an issue without taking it, and skip chooses which issue to take: leave one of them out' });
	}
	if (config.recentMinutes !== undefined && !findOnlyLooks(config)) {
		problems.push({ field: 'recentMinutes', message: 'recentMinutes asks whether there is anything new, without taking it: set peek to true beside it' });
	}
	// Compared as it is written, such a label leaves nothing out, and the run takes what it was to pass over.
	if (Array.isArray(config.withoutLabels) && config.withoutLabels.some((label) => String(label).includes('{{'))) {
		problems.push({ field: 'withoutLabels', code: 'ISSUE_LABEL_NOT_TEMPLATE', message: 'withoutLabels is not a template: write the label itself' });
	}
	// Such a label is searched for as it is written, so nothing matches it. ⚠ One saved before this was looked at loads and searches as it did.
	if (!stored && Array.isArray(config.labels) && config.labels.some((label) => String(label).includes('{{'))) {
		problems.push({ field: 'labels', code: 'ISSUE_LABEL_NOT_TEMPLATE', message: 'labels of issue.find is not a template: write the label itself' });
	}
	const contradicted = askedAndLeftOut(config.labels, config.withoutLabels);
	if (contradicted !== undefined) {
		problems.push({ field: 'withoutLabels', code: 'ISSUE_LABELS_CONTRADICT', message: `${contradicted} is in labels too, so no issue can match: leave it out of one of them` });
	}
	return problems;
}
