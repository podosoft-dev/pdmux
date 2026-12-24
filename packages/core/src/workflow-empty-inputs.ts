/**
 * A value that is empty or not there yet: which inputs may hold "", and which settings refuse to be filled in with nothing.
 *
 * ⚠ AN EMPTY VALUE IN A COMMAND OR A PATH NAMES SOMETHING ELSE, NOT NOTHING. `work/{{ inputs.x }}` with an empty `x` is
 * `work/`, the parent of every folder it could have named, and an empty working folder is the host account's own. A text a
 * person or a model reads loses a word; `rm -rf` loses the folder. So a setting that becomes a command's argument, a folder,
 * a path or an address refuses it and the step fails as it does for an input that has no value; every other text takes it.
 *
 * ⚠ THE SAME TABLE FOR A REPEAT GROUP'S FIRST PASS. A step inside reads what the pass before left, and in the first pass there is
 * nothing: a prompt or a condition reads that as empty, and a setting that refuses an empty input refuses this too, in whole or in
 * part (`refusesNotYet`). `rm -rf work/{{ nodes.check.output.stdout }}` was sent as `rm -rf work/` before `check` had run.
 *
 * ⚠ ONE TABLE FOR A STEP, A TRACE AND A CONTINUE. All three ask here, so none of them lets through what another refuses.
 * `[TC-PDFLOW-751]` lists every template setting there is with its rule: a new one fails that test until somebody chooses.
 */
import type { WorkflowInput, WorkflowNode } from './workflow-definition.js';

/**
 * What a setting does with an input that is "".
 * `allow`: fills it in. `part`: refuses it where it fills in only a part of the text (a text that is the one template takes
 * it: an empty argument is an argument). `any`: refuses it, for a setting that has to name a place.
 */
export type EmptyInputRule = 'allow' | 'part' | 'any';

const RULES: Readonly<Record<string, Readonly<Record<string, EmptyInputRule>>>> = {
	'agent.start': { cwd: 'any' },
	'agent.judge': { ai: 'any', cwd: 'any' },
	'agent.run': { ai: 'any', cwd: 'any' },
	// No AI has an empty name.
	'session.pick': { ai: 'any' },
	// `outcomes`: a value an outcome sets is what a later step puts in its own command.
	'host.exec': { args: 'part', cwd: 'any', outcomes: 'any' },
	'http.request': { path: 'any' },
	'issue.get': { issue: 'any', save: 'any' },
	'issue.move': { issue: 'any', to: 'any' },
	// A label short of a part is another label (`team-`), and an empty status none.
	'issue.update': { issue: 'any', addLabels: 'any', removeLabels: 'any', status: 'any' },
	'claim.set': { repo: 'any' },
	'claim.check': { repo: 'any' },
	'claim.release': { repo: 'any' },
};

/** Whether the value at `path` may be "" for a reason a command or a path has to refuse: an input nobody filled in, or a value the workflow never remembered. */
export function mayComeEmpty(path: readonly string[] | null): boolean {
	return path?.[0] === 'inputs' || (path?.[0] === 'subject' && (path[1] === 'state' || path[1] === 'newComments'));
}

/** Settings typed into a coding CLI: a line that starts with `!` is one it runs in a shell, also when only templates come before the `!`. */
const TYPED: Readonly<Record<string, readonly string[]>> = { 'agent.prompt': ['text'], 'agent.answer': ['text'], 'agent.task': ['text', 'nudge'] };

/** What the setting `name` of a node of `type`, written as `template`, does with an input that is "". */
export function emptyInputRule(type: string, name: string, template: string): EmptyInputRule {
	const rule = RULES[type]?.[name];
	if (rule) return rule;
	return TYPED[type]?.includes(name) && template.replace(/\{\{[^{}]*\}\}/g, '').trimStart().startsWith('!') ? 'part' : 'allow';
}

/** A setting's rule, with what a refusal needs to say which setting it was and where the way round it goes. */
export interface EmptySetting {
	rule: EmptyInputRule;
	/** As a trace names it: `args.1`, `cwd`. */
	setting: string;
	/** The repeat group the step is in. */
	group?: string;
}

/** The rule of the setting `name` of `node`, written as `template`; `setting` names the part of it that is filled in. */
export function emptySetting(node: Pick<WorkflowNode, 'type'> & { group?: string }, name: string, template: string, setting = name): EmptySetting {
	return { rule: emptyInputRule(node.type, name, template), setting, ...(node.group !== undefined ? { group: node.group } : {}) };
}

/** Whether a setting refuses a value that a step of its own repeat group has not left. ⚠ The whole text too: an argument that is to come is not an empty argument. */
export function refusesNotYet(rule: EmptyInputRule | undefined): boolean {
	return rule !== undefined && rule !== 'allow';
}

/** Why a value that is not there yet was refused, and how the first pass can go without it. */
export function notYetMessage(path: string, at: Pick<EmptySetting, 'setting' | 'group'>): string {
	return `${at.setting}: ${path} has no value yet, because ${path.split('.')[1] ?? 'that step'} has not finished in this repeat group. Put a condition on {{ repeat.${at.group ?? '<group>'}.pass }} before this step, and send the first pass a way that does not use it`;
}

/** What `notYetMessage` said, for a screen that says it in the reader's language; null for any other message. */
export function readNotYet(message: string | null): { setting: string; path: string; group: string } | null {
	const found = /(?:^|: )(\S+): (nodes\.\S+) has no value yet, .*\{\{ repeat\.(\S+)\.pass \}\}/.exec(message ?? '');
	return found ? { setting: found[1] ?? '', path: found[2] ?? '', group: found[3] ?? '' } : null;
}

/** Why an empty input was refused, for the step that fails on it. */
export function emptyInputMessage(path: string, rule: EmptyInputRule): string {
	return rule === 'part' ? `${path} is empty, and it fills in only a part of this setting` : `${path} is empty, and this setting needs a value there`;
}

/** Whether a run may hold "" for this input: an optional text whose definition gives it a default, so it always has a value. */
export function mayBeEmpty(input: Pick<WorkflowInput, 'type' | 'required' | 'default'>): boolean {
	return !input.required && (input.type === 'string' || input.type === 'text') && input.default !== undefined;
}
