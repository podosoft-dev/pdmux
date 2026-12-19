/**
 * The flags that make an AI CLI act without asking, so that a program an organization defines cannot carry one
 * under a milder mode's name.
 *
 * ⚠ THE BUILT-IN PROFILES' OWN (`AI_PROFILES` in `@pdmux/protocol`, the arguments of `bypass` and `planBypass` that no
 * other mode has); a spec in `apps/api` fails when the two differ. One more is another spelling of the same mode:
 * `--permission-mode bypassPermissions` (Claude Code 2.1.353, `claude --help`, 2026-12-19).
 */
import type { AiProgramSpec, ProgramPermissionMode } from './workflow-programs.js';

/** A flag alone, or a flag that does it with this value. */
export interface SkipFlag {
	flag: string;
	value?: string;
}

export const SKIP_APPROVAL_FLAGS: Readonly<Record<string, readonly SkipFlag[]>> = {
	claude: [{ flag: '--dangerously-skip-permissions' }, { flag: '--allow-dangerously-skip-permissions' }, { flag: '--permission-mode', value: 'bypassPermissions' }],
	codex: [{ flag: '--dangerously-bypass-approvals-and-sandbox' }],
	opencode: [{ flag: '--auto' }],
	gemini: [{ flag: '--approval-mode', value: 'yolo' }],
};

/** The flags of the CLIs a definition is known to start, by its id, its command or its process names; of every one when it is none of them, as a wrapper script is. */
function flagsOf(spec: Pick<AiProgramSpec, 'id' | 'command' | 'processNames'>): readonly SkipFlag[] {
	const names = [spec.id, spec.command.split('/').at(-1) ?? '', ...spec.processNames];
	const known = Object.keys(SKIP_APPROVAL_FLAGS).filter((id) => names.includes(id));
	return (known.length > 0 ? known : Object.keys(SKIP_APPROVAL_FLAGS)).flatMap((id) => SKIP_APPROVAL_FLAGS[id] ?? []);
}

/**
 * Whether these argv words hold one of the flags: alone, with `=` and its value, or with its value as the next word. A
 * value that is not there yet counts, as `{}` (a workflow fills it in) or as a flag at the end (what follows is its value).
 */
export function hasSkipFlag(words: readonly string[], flags: readonly SkipFlag[] = Object.values(SKIP_APPROVAL_FLAGS).flat()): boolean {
	return words.some((word, index) => {
		const cut = word.indexOf('=');
		const name = cut < 0 ? word : word.slice(0, cut);
		const value = cut < 0 ? words[index + 1] : word.slice(cut + 1);
		return flags.some((known) => known.flag === name && (known.value === undefined || value === undefined || value === known.value || value.includes('{}')));
	});
}

/** The argument lists of a definition that a start may add while its mode says it asks. */
const ASKING_ARGS = ['modelArgs', 'effortArgs', 'acceptEditsArgs', 'planArgs', 'autoArgs'] as const;

/** The argument lists of a definition, its two bypass modes' aside, that hold such a flag. */
export function hiddenSkipFlags(spec: AiProgramSpec): Array<(typeof ASKING_ARGS)[number] | 'listModels'> {
	const flags = flagsOf(spec);
	return ([...ASKING_ARGS, 'listModels'] as const).filter((field) => hasSkipFlag(spec[field] ?? [], flags));
}

/** What of a start adds such a flag: the mode it names, or that it names a model or an effort level. */
export type SkippingPart = ProgramPermissionMode | 'model' | 'effort';

const PART_OF: Readonly<Record<(typeof ASKING_ARGS)[number], SkippingPart>> = { modelArgs: 'model', effortArgs: 'effort', acceptEditsArgs: 'acceptEdits', planArgs: 'plan', autoArgs: 'auto' };

export function skippingParts(spec: AiProgramSpec): SkippingPart[] {
	return hiddenSkipFlags(spec).flatMap((field) => (field === 'listModels' ? [] : [PART_OF[field]]));
}
