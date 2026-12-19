/**
 * The AI CLIs a workflow can start, and what each start may ask of them.
 *
 * A program is a built-in profile the agent ships (`AI_PROFILES` in `@pdmux/protocol`)
 * or one an organization defines (`AiProgramSpec`), which the server sends to its
 * agents as a profile of the same id — so a definition with a built-in's id replaces it.
 *
 * ⚠ AN EMPTY MODEL, EFFORT OR PERMISSION IS NOT A GAP TO FILL. The agent leaves the
 * flag out (`Launch.Argv`) and the CLI runs on its own default; the editor says so.
 * What is refused here is a value the program has no flag for: the agent would refuse
 * the start (`LAUNCH_*_UNSUPPORTED`), and the place to learn that is the editor, not
 * a run that failed on a host at night.
 */
import type { WorkflowDefinition, WorkflowIssue } from './workflow-definition.js';
import { asksBeforeNothing, WORKFLOW_LAUNCH_PATTERN, WORKFLOW_PROGRAM_PATTERN } from './workflow-definition.js';
import { hasSkipFlag, hiddenSkipFlags, skippingParts, type SkippingPart } from './skip-approvals.js';

/** The permission modes beyond the program's own default. */
export const PROGRAM_PERMISSION_MODES = ['acceptEdits', 'plan', 'bypass', 'planBypass', 'auto'] as const;
export type ProgramPermissionMode = (typeof PROGRAM_PERMISSION_MODES)[number];

/** What a workflow's editor needs to know about one program. */
export interface ProgramCaps {
	id: string;
	label: string;
	/** `override` is an organization's definition with a built-in's id. */
	source: 'builtin' | 'custom' | 'override';
	/** The agent knows how to type its command line. */
	startable: boolean;
	/** The agent can tell when it is ready for a prompt (a screen rule for `idle`). */
	detects: boolean;
	/** It has a flag for each of these; without one, a value is refused. */
	model: boolean;
	effort: boolean;
	/** Effort levels to offer; empty when the program takes any word. */
	efforts: readonly string[];
	permissions: readonly ProgramPermissionMode[];
	/** Models to suggest; a person may type any other. */
	models: readonly string[];
	/**
	 * What of a start makes this program act without asking although the mode's name says it asks: its definition, saved
	 * before that was refused, holds such a flag there (`skip-approvals.ts`). Absent when nothing does.
	 */
	skips?: readonly SkippingPart[];
}

/**
 * What the agent's built-in profiles do not carry: a name for people, the effort
 * levels each CLI lists (2026-12-09: Claude Code 2.1.340 `--effort`, Codex 0.175.0
 * `model_reasoning_effort`) and the model aliases it documents (`claude --help`:
 * "an alias for the latest model (e.g. 'sonnet' or 'opus')").
 *
 * `exitText` is what `agent.stop` types to end the CLI (2026-12-16: the command each lists
 * itself, Claude Code 2.1.348 `/exit`, Codex 0.178.0 `/quit`, opencode 1.19.6 `/exit` and
 * Gemini CLI 0.74.0 `/quit`; the last two were pasted into the running CLI, which went back to
 * its shell, opencode after about five seconds).
 *
 * ⚠ A PROGRAM NOBODY CHECKED HAS NONE. A guess would go to a model as a prompt; without one the
 * step types nothing and says where to write the command (`STOP_NO_COMMAND`).
 */
export const BUILTIN_PROGRAM_HINTS: Readonly<Record<string, { label: string; efforts?: readonly string[]; models?: readonly string[]; exitText?: string }>> = {
	claude: { label: 'Claude Code', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], models: ['sonnet', 'opus', 'haiku'], exitText: '/exit' },
	codex: { label: 'Codex', efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'], exitText: '/quit' },
	opencode: { label: 'opencode', exitText: '/exit' },
	gemini: { label: 'Gemini CLI', exitText: '/quit' },
};

/** The parts of a profile (`aiProfileSchema`) that say what a start may ask. */
export interface LaunchProfileLike {
	id: string;
	rules?: readonly { state: string }[];
	launch?: {
		model?: readonly string[];
		effort?: readonly string[];
		permission?: readonly { mode: string }[];
	};
}

export function programCapsOf(
	profile: LaunchProfileLike,
	meta: { label?: string; source: ProgramCaps['source']; efforts?: readonly string[]; models?: readonly string[] },
): ProgramCaps {
	const launch = profile.launch;
	const modes = new Set((launch?.permission ?? []).map((permission) => permission.mode));
	return {
		id: profile.id,
		label: meta.label?.trim() || BUILTIN_PROGRAM_HINTS[profile.id]?.label || profile.id,
		source: meta.source,
		startable: launch !== undefined,
		detects: (profile.rules ?? []).some((rule) => rule.state === 'idle'),
		model: (launch?.model?.length ?? 0) > 0,
		effort: (launch?.effort?.length ?? 0) > 0,
		efforts: (launch?.effort?.length ?? 0) > 0 ? [...(meta.efforts ?? [])] : [],
		permissions: PROGRAM_PERMISSION_MODES.filter((mode) => modes.has(mode)),
		models: [...(meta.models ?? [])],
	};
}

/** An organization's definition of a program. Flag lists are argv words; `{}` is the chosen value. */
export interface AiProgramSpec {
	id: string;
	label: string;
	/** One executable: a name looked up on the PATH, or a path. Never a shell line. */
	command: string;
	modelArgs: string[];
	effortArgs: string[];
	efforts: string[];
	models: string[];
	acceptEditsArgs: string[];
	/** Arguments that start it in plan mode. Absent in a definition saved before plan mode existed. */
	planArgs?: string[];
	bypassArgs: string[];
	/** Arguments that start it in plan mode with bypass on offer once the plan is approved. Absent before that mode existed. */
	planBypassArgs?: string[];
	/** Arguments that start it in its own auto mode, where it judges each action itself. Absent before that mode existed. */
	autoArgs?: string[];
	/** Process names that mean this program is running; the command's base name when empty. */
	processNames: string[];
	/** Arguments that make it print its models, one per line. */
	listModels: string[];
	/** RE2 patterns for lines of its screen. `ready` is what lets a start succeed. */
	readyPattern?: string;
	busyPattern?: string;
	waitingPattern?: string;
	/** The input row's prefix: what lets a pasted prompt be confirmed before Enter. */
	promptPattern?: string;
	/** It takes a multi-line prompt as one bracketed paste. */
	paste: boolean;
	/** What `agent.stop` types to end it: one line. Absent: the built-in's, when the id is one (`exitTextOf`). */
	exitText?: string;
}

export const AI_PROGRAM_LIMITS = { programs: 16, label: 64, command: 64, args: 4, permissionArgs: 8, arg: 256, efforts: 8, models: 32, model: 128, names: 8, name: 64, pattern: 512, exitText: 64 } as const;

/** One executable word or path: no spaces, quotes or anything a shell reads. */
export const AI_PROGRAM_COMMAND_PATTERN = /^[A-Za-z0-9._/+-]+$/;
const ARG_PATTERN = /^\S+$/;
/** One line a person could type: no control character, so no Enter, Escape or second line hides in it. */
const EXIT_TEXT_PATTERN = /^[^\p{C}\p{Zl}\p{Zp}]+$/u;

/** Splits a flag template a person typed (`--model {}`) into argv words. */
export function argsOfTemplate(text: string): string[] {
	return text.split(/\s+/).filter((word) => word.length > 0);
}

export interface AiProgramProblem {
	field: keyof AiProgramSpec;
	code: string;
}

/**
 * What is wrong with a definition, by field. The server refuses a definition with any
 * problem; the settings form shows the same list under its fields.
 */
export function aiProgramProblems(spec: AiProgramSpec): AiProgramProblem[] {
	const problems: AiProgramProblem[] = [];
	const add = (field: keyof AiProgramSpec, code: string): void => {
		problems.push({ field, code });
	};
	const words = (field: keyof AiProgramSpec, values: readonly string[], max: number, value: boolean): void => {
		if (values.length > max || values.some((word) => word.length > AI_PROGRAM_LIMITS.arg || !ARG_PATTERN.test(word))) add(field, 'AI_PROGRAM_ARGS_INVALID');
		else if (value && values.length > 0 && !values.some((word) => word.includes('{}'))) add(field, 'AI_PROGRAM_ARGS_NO_VALUE');
		else if (!value && values.some((word) => word.includes('{}'))) add(field, 'AI_PROGRAM_ARGS_INVALID');
	};
	if (!WORKFLOW_PROGRAM_PATTERN.test(spec.id)) add('id', 'AI_PROGRAM_ID_INVALID');
	if (spec.label.trim().length === 0 || spec.label.length > AI_PROGRAM_LIMITS.label) add('label', 'AI_PROGRAM_LABEL_INVALID');
	if (spec.command.length === 0 || spec.command.length > AI_PROGRAM_LIMITS.command || !AI_PROGRAM_COMMAND_PATTERN.test(spec.command) || spec.command.startsWith('-')) {
		add('command', 'AI_PROGRAM_COMMAND_INVALID');
	}
	words('modelArgs', spec.modelArgs, AI_PROGRAM_LIMITS.args, true);
	words('effortArgs', spec.effortArgs, AI_PROGRAM_LIMITS.args, true);
	words('acceptEditsArgs', spec.acceptEditsArgs, AI_PROGRAM_LIMITS.permissionArgs, false);
	words('planArgs', spec.planArgs ?? [], AI_PROGRAM_LIMITS.permissionArgs, false);
	words('bypassArgs', spec.bypassArgs, AI_PROGRAM_LIMITS.permissionArgs, false);
	words('planBypassArgs', spec.planBypassArgs ?? [], AI_PROGRAM_LIMITS.permissionArgs, false);
	words('autoArgs', spec.autoArgs ?? [], AI_PROGRAM_LIMITS.permissionArgs, false);
	words('listModels', spec.listModels, AI_PROGRAM_LIMITS.args, false);
	if (spec.efforts.length > AI_PROGRAM_LIMITS.efforts || spec.efforts.some((level) => level.length > 32 || !WORKFLOW_LAUNCH_PATTERN.test(level))) add('efforts', 'AI_PROGRAM_VALUES_INVALID');
	if (spec.models.length > AI_PROGRAM_LIMITS.models || spec.models.some((model) => model.length > AI_PROGRAM_LIMITS.model || !WORKFLOW_LAUNCH_PATTERN.test(model))) add('models', 'AI_PROGRAM_VALUES_INVALID');
	if (spec.processNames.length > AI_PROGRAM_LIMITS.names || spec.processNames.some((name) => name.length === 0 || name.length > AI_PROGRAM_LIMITS.name || !ARG_PATTERN.test(name))) {
		add('processNames', 'AI_PROGRAM_VALUES_INVALID');
	}
	for (const field of hiddenSkipFlags(spec)) add(field, 'AI_PROGRAM_ARGS_SKIP_APPROVALS');
	for (const field of ['readyPattern', 'busyPattern', 'waitingPattern', 'promptPattern'] as const) {
		const pattern = spec[field];
		if (pattern !== undefined && (pattern.length === 0 || pattern.length > AI_PROGRAM_LIMITS.pattern)) add(field, 'AI_PROGRAM_PATTERN_INVALID');
	}
	if (spec.exitText !== undefined && (spec.exitText.trim().length === 0 || [...spec.exitText].length > AI_PROGRAM_LIMITS.exitText || !EXIT_TEXT_PATTERN.test(spec.exitText))) add('exitText', 'AI_PROGRAM_EXIT_INVALID');
	return problems;
}

/**
 * What ends the program `id`: its definition's own command, else the built-in's of that id, else
 * null (nobody wrote one). A definition that replaces a built-in without saying keeps the built-in's.
 */
export function exitTextOf(specs: readonly Pick<AiProgramSpec, 'id' | 'exitText'>[], id: string): string | null {
	return specs.find((spec) => spec.id === id)?.exitText ?? (Object.hasOwn(BUILTIN_PROGRAM_HINTS, id) ? BUILTIN_PROGRAM_HINTS[id]?.exitText : undefined) ?? null;
}

/** The definition brings screen rules of its own, which replace a built-in's. */
export function hasScreenRules(spec: Pick<AiProgramSpec, 'readyPattern' | 'busyPattern' | 'waitingPattern'>): boolean {
	return spec.readyPattern !== undefined || spec.busyPattern !== undefined || spec.waitingPattern !== undefined;
}

/** The arguments a definition adds for one permission mode. */
export function permissionArgsOf(spec: Pick<AiProgramSpec, 'acceptEditsArgs' | 'planArgs' | 'bypassArgs' | 'planBypassArgs' | 'autoArgs'>, mode: ProgramPermissionMode): string[] {
	if (mode === 'acceptEdits') return spec.acceptEditsArgs;
	if (mode === 'plan') return spec.planArgs ?? [];
	if (mode === 'planBypass') return spec.planBypassArgs ?? [];
	if (mode === 'auto') return spec.autoArgs ?? [];
	return spec.bypassArgs;
}

/** The caps of an organization's definition. */
export function programCapsOfSpec(spec: AiProgramSpec, builtin: boolean, builtinDetects = false): ProgramCaps {
	const skips = skippingParts(spec);
	return {
		id: spec.id,
		label: spec.label.trim() || spec.id,
		source: builtin ? 'override' : 'custom',
		startable: true,
		// An override with screen patterns of its own replaces the built-in's rules.
		detects: spec.readyPattern !== undefined || (builtinDetects && !hasScreenRules(spec)),
		model: spec.modelArgs.length > 0,
		effort: spec.effortArgs.length > 0,
		efforts: spec.effortArgs.length > 0 ? [...spec.efforts] : [],
		permissions: PROGRAM_PERMISSION_MODES.filter((mode) => permissionArgsOf(spec, mode).length > 0),
		models: [...spec.models],
		...(skips.length > 0 ? { skips } : {}),
	};
}

/**
 * Whether a start of a CLI acts without asking: by the mode it names, or by what its program's definition adds to the
 * command line (`ProgramCaps.skips`). Whoever asks for the permission to bypass asks this, not the mode's name alone.
 */
export function startAsksNothing(start: { program?: unknown; permissionMode?: unknown; model?: unknown; effort?: unknown }, programs: readonly ProgramCaps[]): boolean {
	if (asksBeforeNothing(start.permissionMode)) return true;
	const given = (value: unknown): value is string => typeof value === 'string' && value !== '';
	// A model or an effort level is one word of the command line, and a definition may put it there bare.
	if ([start.model, start.effort].some((value) => given(value) && hasSkipFlag([value]))) return true;
	const skips = programs.find((program) => program.id === start.program)?.skips ?? [];
	return skips.some((part) => (part === 'model' || part === 'effort' ? given(start[part]) : part === start.permissionMode));
}

/**
 * The problems with each `agent.start` for the programs this organization has: a
 * program nobody defined, one the agent cannot start, and a model, effort or
 * permission mode it has no flag for, and one whose ready screen it cannot tell. Paths match `parseWorkflow`'s, so the editor
 * files them under the same fields. So does a start that acts without asking in a mode whose name
 * says it asks: `parseWorkflow` knows the modes, not the programs.
 */
export function agentStartIssues(definition: Pick<WorkflowDefinition, 'nodes' | 'allowBypass'>, programs: readonly ProgramCaps[]): WorkflowIssue[] {
	const byId = new Map(programs.map((program) => [program.id, program] as const));
	const issues: WorkflowIssue[] = [];
	definition.nodes.forEach((node, index) => {
		if (node.type !== 'agent.start') return;
		const path = `nodes[${index}].config`;
		const at = { nodeId: node.id };
		const config = node.config;
		const id = typeof config.program === 'string' ? config.program : '';
		if (id === '') return;
		const program = byId.get(id);
		if (!program) {
			issues.push({ path: `${path}.program`, code: 'PROGRAM_UNKNOWN', message: `No AI program ${id} is defined`, ...at });
			return;
		}
		if (!program.startable) {
			issues.push({ path: `${path}.program`, code: 'PROGRAM_NOT_STARTABLE', message: `The agent has no command line for ${id}`, ...at });
			return;
		}
		if (!program.detects) {
			// The agent's start waits until the program shows it is ready; without a rule for
			// that, every start would run out its time.
			issues.push({ path: `${path}.program`, code: 'PROGRAM_NOT_DETECTED', message: `${id} has no pattern for its ready screen`, ...at });
		}
		if (typeof config.model === 'string' && config.model !== '' && !program.model) {
			issues.push({ path: `${path}.model`, code: 'PROGRAM_MODEL_UNSUPPORTED', message: `${id} takes no model`, ...at });
		}
		if (typeof config.effort === 'string' && config.effort !== '' && !program.effort) {
			issues.push({ path: `${path}.effort`, code: 'PROGRAM_EFFORT_UNSUPPORTED', message: `${id} takes no effort level`, ...at });
		}
		const mode = config.permissionMode;
		// `default` and `cli` need no argument of the program's: every program takes them.
		if (typeof mode === 'string' && mode !== 'default' && mode !== 'cli' && !(program.permissions as readonly string[]).includes(mode)) {
			issues.push({ path: `${path}.permissionMode`, code: 'PROGRAM_PERMISSION_UNSUPPORTED', message: `${id} has no ${mode} mode`, ...at });
		}
		if (!asksBeforeNothing(mode) && startAsksNothing(config, programs) && definition.allowBypass !== true) {
			issues.push({ path: `${path}.permissionMode`, code: 'BYPASS_NOT_ALLOWED', message: `The definition of ${id} starts it without asking, which needs allowBypass: true on the workflow, which only a fleet administrator can save`, ...at });
		}
	});
	return issues;
}
