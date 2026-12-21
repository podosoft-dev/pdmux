/**
 * What a template setting does with a path that names nothing: the step fails, it reads as empty, or a mark stands in its place.
 *
 * ⚠ A TEXT FOR A PERSON GOES OUT WITH A MARK, EVERYTHING ELSE KEEPS FAILING. The step that tells somebody about a failure often
 * reads a step the failure kept from running; failing too, it told nobody. A command, a folder, a prompt, a condition and a
 * request's body are read by a machine or worked from, so a hole in one of those still fails the step and nothing is sent.
 *
 * ⚠ ONLY A STEP'S OUTPUT IS MARKED. An input, the trigger and the run's subject are known before the first step: a missing one
 * is a mistake in the workflow or in how it was started, and the text fails as before.
 *
 * ⚠ ONE TABLE FOR A STEP, A TRACE AND A CONTINUE, as `workflow-empty-inputs.ts` is for an input that is "".
 */
import type { WorkflowNode } from './workflow-definition.js';

/** What stands where a value was missing: it needs no language, and in an address it names no parent. */
export const MISSING_MARK = '—';

export type MissingRule = 'error' | 'empty' | 'mark';

/**
 * The settings a person reads. Not a notification's `key` (it decides whether two notifications are the same one), not an
 * approval's `facts` (they say "not given" themselves), and not a prompt or a judge's question (a model would work from half of it).
 */
const PERSON_TEXT: Readonly<Record<string, readonly string[]>> = {
	notify: ['title', 'message'],
	handoff: ['message', 'localized'],
	approval: ['title', 'message', 'localized'],
	'issue.update': ['comment'],
	'issue.move': ['comment'],
};

/** Whether the setting `name` of a node of `type` is a text a person reads. */
export function isPersonText(type: string, name: string): boolean {
	return PERSON_TEXT[type]?.includes(name) ?? false;
}

/** What the setting `name` of `node` does with a path that names nothing. */
export function missingRule(node: Pick<WorkflowNode, 'type' | 'config'>, name: string): MissingRule {
	// A claim says what it knows; the repository is the one part it cannot do without.
	if (node.type.startsWith('claim.')) return name === 'repo' ? 'error' : 'empty';
	// ⚠ The usual way to a pick is the one that asked nobody: the step `prefer` names did not run then, and the order alone decides.
	if (node.type === 'session.pick') return name === 'prefer' ? 'empty' : 'error';
	// A tag that comes to nothing is left off the session (the engine's `tagStep`).
	if (node.type === 'session.tag') return 'empty';
	if (node.type === 'condition') return name === 'left' && node.config.op === 'exists' ? 'empty' : 'error';
	return isPersonText(node.type, name) ? 'mark' : 'error';
}

/**
 * Whether the setting `name` of a node of `type` reads only steps that succeeded, and in a repeat group only in its last pass
 * (`TemplateContext.unanswered`). Any other setting also reads what a failed step and an earlier pass left.
 * ⚠ What a script printed before it failed is no answer, and neither is one about the hosts as they were a pass ago: `prefer`
 * would put such a host before the one that is plainly first now.
 */
export function readsAnswersOnly(type: string, name: string): boolean {
	return type === 'session.pick' && name === 'prefer';
}

/** Whether a missing `path` of such a setting is marked: an earlier step's output, and nothing else. */
export function marksMissing(rule: MissingRule | undefined, path: readonly string[]): boolean {
	return rule === 'mark' && path[0] === 'nodes';
}
