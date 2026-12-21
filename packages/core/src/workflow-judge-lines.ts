/**
 * The lines that leave a judge of a run under way when a person changes where its choices come from: answers written by hand, or the hosts
 * of a `session.look`. A judge's branches are its choices, so every line that leaves it hangs on the kind it had before.
 *
 * ⚠ NOT WHAT THE EDITOR DOES WITH A WORKFLOW (`askAboutHosts`, `askAboutAnswers` of the web app). There a person draws the lines that are
 * missing. In a run no line can be drawn, so what led on from the judge has to lead on after the change as well, or the change is refused.
 */
import { edgeConditions, type WorkflowDefinition, type WorkflowEdge, type WorkflowIssue, type WorkflowNode } from './workflow-definition.js';
import { JUDGE_HOST_BRANCH } from './workflow-host-choice.js';

type Judge = Pick<WorkflowNode, 'id' | 'type' | 'config'>;

/** How many lines a refusal names. */
const NAMED_LINES = 5;

const choosesHost = (judge: Judge): boolean => judge.config.choicesFrom !== undefined;

/** Whether an edit changes where a judge's choices come from. */
export function judgeTurns(before: Judge, after: Judge): boolean {
	return before.type === 'agent.judge' && after.type === 'agent.judge' && choosesHost(before) !== choosesHost(after);
}

function answerIds(judge: Judge): string[] {
	const { choices } = judge.config;
	return (Array.isArray(choices) ? (choices as unknown[]) : []).flatMap((choice) => {
		const id = typeof choice === 'object' && choice !== null ? (choice as { id?: unknown }).id : undefined;
		return typeof id === 'string' ? [id] : [];
	});
}

const hung = ({ main: _main, ...edge }: WorkflowEdge, when: string, main: boolean): WorkflowEdge => ({ ...edge, when, ...(main ? { main: true as const } : {}) });

/**
 * The edges of a run after `before` became `after`; `edges` itself when the judge did not change over.
 *
 * - To the hosts of a look: the way it goes is that of its main line, else of its first answer that has a line. Those lines become the lines
 *   of its only branch, and a line of another answer to the same step goes into them.
 * - To answers: a line of the chosen host becomes one for every answer, so that nothing ahead is passed over for an answer without a line.
 *
 * ⚠ A LINE INTO A STEP THAT STARTED IS LEFT, and so is one of another answer to another step: which of the two was meant is not this
 * function's to say. Each stays as it was, on a branch the judge no longer has, where `parseWorkflow` refuses it by its id.
 */
export function judgeLines(edges: readonly WorkflowEdge[], before: Judge, after: Judge, started: ReadonlySet<string>, newEdgeId: () => string): WorkflowEdge[] {
	if (!judgeTurns(before, after)) return [...edges];
	const has = new Set(edgeConditions(after));
	const free = (edge: WorkflowEdge): boolean => edge.from === before.id && !has.has(edge.when) && !started.has(edge.to);

	if (!choosesHost(after)) {
		const [first, ...others] = answerIds(after);
		if (first === undefined) return [...edges];
		return edges.flatMap((edge) => (free(edge) && edge.when === JUDGE_HOST_BRANCH
			? [hung(edge, first, edge.main === true), ...others.map((answer) => hung({ ...edge, id: newEdgeId() }, answer, false))]
			: [edge]));
	}

	const own = edges.filter((edge) => edge.from === before.id);
	const moving = own.filter(free);
	const order = answerIds(before);
	const way = own.some((edge) => edge.when === JUDGE_HOST_BRANCH) ? JUDGE_HOST_BRANCH : (moving.find((edge) => edge.main) ?? order.map((answer) => moving.find((edge) => edge.when === answer)).find((edge) => edge !== undefined))?.when;
	if (way === undefined) return [...edges];
	const leads = new Map(own.filter((edge) => edge.when === way && (way === JUDGE_HOST_BRANCH || free(edge))).map((edge) => [edge.to, edge.id] as const));
	const gone = new Set(moving.filter((edge) => leads.has(edge.to) && leads.get(edge.to) !== edge.id).map((edge) => edge.id));
	const marked = new Set(own.filter((edge) => edge.main && (gone.has(edge.id) || leads.get(edge.to) === edge.id)).map((edge) => edge.to));
	return edges.filter((edge) => !gone.has(edge.id)).map((edge) => (edge.from === before.id && leads.get(edge.to) === edge.id ? hung(edge, JUDGE_HOST_BRANCH, marked.has(edge.to)) : edge));
}

/** What a refused change of a judge says when lines are left on a branch it no longer has: each by its id, its steps and its branch. Null when none is. */
export function linesLeft(definition: Pick<WorkflowDefinition, 'edges'>, judge: Judge, issues: readonly WorkflowIssue[]): string | null {
	const left = issues.filter((issue) => issue.code === 'EDGE_BAD_CONDITION').flatMap((issue) => definition.edges.filter((edge) => edge.id === issue.edgeId));
	if (left.length === 0) return null;
	const named = left.slice(0, NAMED_LINES).map((edge) => `${edge.id} (${edge.from} to ${edge.to} on ${edge.when})`).join(', ');
	const more = left.length > NAMED_LINES ? ` and ${left.length - NAMED_LINES} more` : '';
	return `${judge.id} would no longer end in a way that a line hangs on: ${named}${more}. Lines cannot be changed in a run; keep where its choices come from, or change the workflow and run it again`;
}
