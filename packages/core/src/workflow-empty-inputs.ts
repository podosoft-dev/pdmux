/**
 * A run input whose value is "": which inputs may hold it, and which settings refuse to be filled in with it.
 *
 * ⚠ AN EMPTY VALUE IN A COMMAND OR A PATH NAMES SOMETHING ELSE, NOT NOTHING. `work/{{ inputs.x }}` with an empty `x` is
 * `work/`, the parent of every folder it could have named, and an empty working folder is the host account's own. A text a
 * person or a model reads loses a word; `rm -rf` loses the folder. So a setting that becomes a command's argument, a folder,
 * a path or an address refuses it and the step fails as it does for an input that has no value; every other text takes it.
 *
 * ⚠ ONE TABLE FOR A STEP, A TRACE AND A CONTINUE. All three ask here, so none of them lets through what another refuses.
 * `[TC-PDFLOW-751]` lists every template setting there is with its rule: a new one fails that test until somebody chooses.
 */
import type { WorkflowInput } from './workflow-definition.js';

/**
 * What a setting does with an input that is "".
 * `allow`: fills it in. `part`: refuses it where it fills in only a part of the text (a text that is the one template takes
 * it: an empty argument is an argument). `any`: refuses it, for a setting that has to name a place.
 */
export type EmptyInputRule = 'allow' | 'part' | 'any';

const RULES: Readonly<Record<string, Readonly<Record<string, EmptyInputRule>>>> = {
	'agent.start': { cwd: 'any' },
	'agent.judge': { cwd: 'any' },
	// `outcomes`: a value an outcome sets is what a later step puts in its own command.
	'host.exec': { args: 'part', cwd: 'any', outcomes: 'any' },
	'http.request': { path: 'any' },
	'issue.get': { issue: 'any', save: 'any' },
	'issue.update': { issue: 'any' },
	'claim.set': { repo: 'any' },
	'claim.check': { repo: 'any' },
	'claim.release': { repo: 'any' },
};

/** Settings typed into a coding CLI: a line that starts with `!` is one it runs in a shell, also when only templates come before the `!`. */
const TYPED: Readonly<Record<string, readonly string[]>> = { 'agent.prompt': ['text'], 'agent.answer': ['text'], 'agent.task': ['text', 'nudge'] };

/** What the setting `name` of a node of `type`, written as `template`, does with an input that is "". */
export function emptyInputRule(type: string, name: string, template: string): EmptyInputRule {
	const rule = RULES[type]?.[name];
	if (rule) return rule;
	return TYPED[type]?.includes(name) && template.replace(/\{\{[^{}]*\}\}/g, '').trimStart().startsWith('!') ? 'part' : 'allow';
}

/** Why an empty input was refused, for the step that fails on it. */
export function emptyInputMessage(path: string, rule: EmptyInputRule): string {
	return rule === 'part' ? `${path} is empty, and it fills in only a part of this setting` : `${path} is empty, and this setting needs a value there`;
}

/** Whether a run may hold "" for this input: an optional text whose definition gives it a default, so it always has a value. */
export function mayBeEmpty(input: Pick<WorkflowInput, 'type' | 'required' | 'default'>): boolean {
	return !input.required && (input.type === 'string' || input.type === 'text') && input.default !== undefined;
}
