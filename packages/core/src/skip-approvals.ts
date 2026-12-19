/**
 * The flags that make an AI CLI act without asking, so that a program an organization defines cannot carry one
 * under a milder mode's name.
 *
 * ⚠ MORE THAN THE BUILT-IN PROFILES' OWN. The arguments of `bypass` and `planBypass` in `AI_PROFILES`
 * (`@pdmux/protocol`) are all here (a spec in `apps/api` fails otherwise), and so are the other spellings the CLIs take:
 * Codex 0.179.0 was asked on 2026-12-19 and takes `--yolo`, `-a never` and `-c approval_policy=never`, and without its
 * sandbox it has nothing to ask about; Claude Code 2.1.353 takes the mode in `--settings` too. Gemini's `--yolo` and
 * `-y` are from its documentation, not tried.
 *
 * Not here, because no argument says it: a settings file, a Codex profile, a list of allowed tools, and modes in which
 * another model answers (`auto`, `--approve-for-me`).
 */
import type { AiProgramSpec, ProgramPermissionMode } from './workflow-programs.js';

/** A flag alone, or with its value: this one, or JSON settings whose `mode` is this one. */
export interface SkipFlag {
	flag: string;
	value?: string;
	mode?: string;
	/**
	 * A word many programs have for something else, `-s` or `-c`. Of a command pdmux does not know it counts only with the
	 * whole value beside it, and one that takes none only as a word of its own.
	 */
	common?: true;
	/** Counts among other letters in one word too: `-dy`. */
	clusters?: true;
}

/** Codex's settings, which `-c` and `--config` take as `key=value`. */
const CODEX_SETTINGS = ['approval_policy=never', 'sandbox_mode=danger-full-access'];

export const SKIP_APPROVAL_FLAGS: Readonly<Record<string, readonly SkipFlag[]>> = {
	claude: [
		{ flag: '--dangerously-skip-permissions' },
		{ flag: '--allow-dangerously-skip-permissions' },
		{ flag: '--permission-mode', value: 'bypassPermissions' },
		{ flag: '--settings', mode: 'bypassPermissions' },
	],
	codex: [
		{ flag: '--dangerously-bypass-approvals-and-sandbox' },
		{ flag: '--yolo' },
		{ flag: '--ask-for-approval', value: 'never' },
		{ flag: '-a', value: 'never', common: true },
		...['--sandbox', '-s'].map((flag) => ({ flag, value: 'danger-full-access', common: true as const })),
		...['--config', '-c'].flatMap((flag) => CODEX_SETTINGS.map((value) => ({ flag, value, common: true as const }))),
	],
	opencode: [{ flag: '--auto' }],
	gemini: [{ flag: '--approval-mode', value: 'yolo' }, { flag: '--yolo' }, { flag: '-y', common: true, clusters: true }],
};

/**
 * The flags of the CLI a definition starts, and of the ones its id and process names speak of, and whether pdmux knows
 * that CLI. ⚠ THE COMMAND DECIDES: one that is none of the known CLIs, as a wrapper script is, can start any of them,
 * whatever the definition is called.
 */
function flagsOf(spec: Pick<AiProgramSpec, 'id' | 'command' | 'processNames'>): { flags: readonly SkipFlag[]; known: boolean } {
	const command = spec.command.split('/').at(-1) ?? '';
	const all = Object.keys(SKIP_APPROVAL_FLAGS);
	const names = [command, spec.id, ...spec.processNames];
	const known = all.includes(command);
	return { flags: (known ? all.filter((id) => names.includes(id)) : all).flatMap((id) => SKIP_APPROVAL_FLAGS[id] ?? []), known };
}

/** A flag's name and its value in one argv word: `--flag=value`, and `-avalue` for one letter. */
function flagWord(word: string): { name: string; value: string | undefined } {
	const cut = word.indexOf('=');
	if (/^-[a-z][^=-]/i.test(word)) return { name: word.slice(0, 2), value: word.slice(2) };
	return cut < 0 ? { name: word, value: undefined } : { name: word.slice(0, cut), value: word.slice(cut + 1) };
}

/** Codex reads a setting as TOML: `approval_policy = "never"` is the same. */
function bare(value: string): string {
	return value.replace(/["'\s]/g, '');
}

/**
 * Whether these argv words hold one of the flags: alone, with `=` and its value, or with its value as the next word. A
 * value that is not there yet counts, as `{}` (a workflow fills it in) or as a flag at the end (what follows is its value),
 * but not of a `common` flag of a command that is not `known`.
 */
export function hasSkipFlag(words: readonly string[], flags: readonly SkipFlag[] = Object.values(SKIP_APPROVAL_FLAGS).flat(), known = true): boolean {
	return words.some((word, index) => {
		const { name, value = words[index + 1] } = flagWord(word);
		return flags.some((flag) => {
			if (known && flag.clusters && /^-[a-z]+/i.exec(word)?.[0].includes(flag.flag.slice(1))) return true;
			if (flag.flag !== name) return false;
			const strict = flag.common === true && !known;
			if (flag.value === undefined && flag.mode === undefined) return !strict || word === name;
			if (value === undefined) return !strict;
			if (flag.mode !== undefined) return value === '{}' || value.includes(flag.mode) || fillsMode(value, flag.mode);
			return bare(value) === flag.value || (strict ? fillsSetting(value, flag.value ?? '') : fillsTo(value, flag.value ?? ''));
		});
	});
}

/** Whether a `key=value` setting whose key is written out can become `wanted`: `sandbox_mode={}`, and not `{}` alone. */
function fillsSetting(value: string, wanted: string): boolean {
	const key = wanted.slice(0, wanted.indexOf('=') + 1);
	return key !== '' && bare(value).startsWith(key) && fillsTo(value, wanted);
}

/** Whether the mode in JSON settings has a part a workflow fills in that can make it `wanted`. A `{}` elsewhere in them is an empty object. */
function fillsMode(settings: string, wanted: string): boolean {
	return [...settings.matchAll(/"defaultMode"\s*:\s*"([^"]*)"/g)].some(([, mode = '']) => fillsTo(mode, wanted));
}

/** Whether a value with `{}` in it can become `wanted`: `model_reasoning_effort={}` never becomes an approval policy. */
function fillsTo(value: string, wanted: string): boolean {
	const at = value.indexOf('{}');
	return at >= 0 && wanted.startsWith(bare(value.slice(0, at))) && wanted.endsWith(bare(value.slice(at + 2)));
}

/** The argument lists of a definition that a start may add while its mode says it asks. */
const ASKING_ARGS = ['modelArgs', 'effortArgs', 'acceptEditsArgs', 'planArgs', 'autoArgs'] as const;

/** The argument lists of a definition, its two bypass modes' aside, that hold such a flag. */
export function hiddenSkipFlags(spec: AiProgramSpec): Array<(typeof ASKING_ARGS)[number] | 'listModels'> {
	const { flags, known } = flagsOf(spec);
	return ([...ASKING_ARGS, 'listModels'] as const).filter((field) => hasSkipFlag(spec[field] ?? [], flags, known));
}

/** What of a start adds such a flag: the mode it names, or that it names a model or an effort level. */
export type SkippingPart = ProgramPermissionMode | 'model' | 'effort';

const PART_OF: Readonly<Record<(typeof ASKING_ARGS)[number], SkippingPart>> = { modelArgs: 'model', effortArgs: 'effort', acceptEditsArgs: 'acceptEdits', planArgs: 'plan', autoArgs: 'auto' };

export function skippingParts(spec: AiProgramSpec): SkippingPart[] {
	return hiddenSkipFlags(spec).flatMap((field) => (field === 'listModels' ? [] : [PART_OF[field]]));
}
