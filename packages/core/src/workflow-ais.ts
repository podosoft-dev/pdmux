/**
 * The AIs a scope names, and which of them a step uses.
 *
 * An `ai` is one program with its model and effort; a `list` names AIs in the order they are tried. A step names either by its
 * key, so an AI that is gone (a subscription that ended, a model that got worse) is changed or switched off in one place.
 *
 * ⚠ NOTHING HERE READS OR HOLDS ANYTHING. It is given the records, what is known of the hosts and what is resting, and says
 * which AI may be used on which host and why the others may not. The engine takes the places.
 */
import type { WorkflowDefinition, WorkflowNode } from './workflow-definition.js';
import { AI_NAMING_TYPES, sameLabel, WORKFLOW_LAUNCH_PATTERN, WORKFLOW_PROGRAM_PATTERN } from './workflow-definition.js';
import { workflowBlockStepId } from './workflow-blocks.js';
import { cutText } from './workflow-task.js';
import type { ProgramCaps } from './workflow-programs.js';

export const AI_KINDS = ['ai', 'list'] as const;
export type AiKind = (typeof AI_KINDS)[number];
export const AI_WHEN_BUSY = ['wait', 'next'] as const;
export const AI_WHEN_NONE = ['stop', 'wait'] as const;
export const AI_LIMITS = { perScope: 64, members: 8, label: 64, concurrent: 50, minLeftPct: 50 } as const;

export interface AiSpec {
	program: string;
	/** Absent: the program's own default, as in an `agent.start` that names none. */
	model?: string;
	effort?: string;
	/** How many sessions may use it at once in the scope; absent, no limit. */
	maxConcurrent?: number;
}

export interface AiListSpec {
	/** Keys of AIs, the first choice first. Never another list's. */
	members: string[];
	/** An account with this much of its tightest limit left, or less, counts as used up. */
	minLeftPct: number;
	/** What to do when every place of an AI is taken: wait for it, or try the next. */
	whenBusy: (typeof AI_WHEN_BUSY)[number];
	/** What to do when no AI is left. One that is only busy is always waited for. */
	whenNone: (typeof AI_WHEN_NONE)[number];
}

/** What a list says when it leaves these out, and what a step that names one AI goes by. */
export const AI_LIST_DEFAULTS: Readonly<Omit<AiListSpec, 'members'>> = { minLeftPct: 5, whenBusy: 'wait', whenNone: 'stop' };

interface AiCommon {
	id: string;
	key: string;
	label: string;
	enabled: boolean;
	/** Goes up with every change; a run keeps the one it chose by. */
	revision: number;
}
export type AiOne = AiCommon & { kind: 'ai'; spec: AiSpec };
export type AiList = AiCommon & { kind: 'list'; spec: AiListSpec };
export type AiRecord = AiOne | AiList;

// ---------------------------------------------------------------- what may be saved

export interface AiProblem {
	field: string;
	code: 'AI_KEY_INVALID' | 'AI_LABEL_INVALID' | 'AI_KIND_INVALID' | 'AI_FIELD_UNKNOWN' | 'AI_VALUE_INVALID' | 'AI_PROGRAM_UNKNOWN' | 'AI_PROGRAM_UNSUPPORTED' | 'AI_MODEL_UNSUPPORTED' | 'AI_EFFORT_UNSUPPORTED' | 'AI_MEMBER_UNKNOWN' | 'AI_MEMBER_TWICE';
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const wholeIn = (value: unknown, min: number, max: number): value is number => typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
const oneOf = <T extends string>(values: readonly T[], value: unknown): value is T => (values as readonly unknown[]).includes(value);

/** An AI's settings as they are stored, or what is wrong with them. A model nobody lists is fine: a list of models is a suggestion. */
export function readAiSpec(raw: unknown, programs: readonly ProgramCaps[]): { spec: AiSpec | null; problems: AiProblem[] } {
	const problems: AiProblem[] = [];
	const add = (field: string, code: AiProblem['code']): unknown => problems.push({ field, code });
	const given = isRecord(raw) ? raw : {};
	// ⚠ A FIELD NOBODY KNOWS IS REFUSED, NOT DROPPED: somebody who writes a permission mode here must learn that the step has it.
	for (const field of Object.keys(given)) if (!['program', 'model', 'effort', 'maxConcurrent'].includes(field)) add(field, 'AI_FIELD_UNKNOWN');
	const { program, model, effort, maxConcurrent } = given;
	const caps = typeof program === 'string' && WORKFLOW_PROGRAM_PATTERN.test(program) ? programs.find(({ id }) => id === program) : undefined;
	if (!caps) add('program', 'AI_PROGRAM_UNKNOWN');
	else if (!caps.startable || !caps.detects) add('program', 'AI_PROGRAM_UNSUPPORTED');
	const word = (field: 'model' | 'effort', value: unknown, max: number): void => {
		if (value === undefined) return;
		if (typeof value !== 'string' || value.length > max || !WORKFLOW_LAUNCH_PATTERN.test(value)) add(field, 'AI_VALUE_INVALID');
		else if (caps && !caps[field]) add(field, field === 'model' ? 'AI_MODEL_UNSUPPORTED' : 'AI_EFFORT_UNSUPPORTED');
	};
	word('model', model, 128);
	word('effort', effort, 32);
	if (maxConcurrent !== undefined && !wholeIn(maxConcurrent, 1, AI_LIMITS.concurrent)) add('maxConcurrent', 'AI_VALUE_INVALID');
	if (problems.length > 0) return { spec: null, problems };
	return { spec: { program: String(program), ...(model === undefined ? {} : { model: String(model) }), ...(effort === undefined ? {} : { effort: String(effort) }), ...(maxConcurrent === undefined ? {} : { maxConcurrent: Number(maxConcurrent) }) }, problems };
}

/** A list's settings as they are stored, what it left out filled in, or what is wrong with them. `ais`: the keys of the scope's AIs. */
export function readAiListSpec(raw: unknown, ais: ReadonlySet<string>): { spec: AiListSpec | null; problems: AiProblem[] } {
	const problems: AiProblem[] = [];
	const add = (field: string, code: AiProblem['code']): unknown => problems.push({ field, code });
	const given = isRecord(raw) ? raw : {};
	for (const field of Object.keys(given)) if (!['members', 'minLeftPct', 'whenBusy', 'whenNone'].includes(field)) add(field, 'AI_FIELD_UNKNOWN');
	const { members, minLeftPct = AI_LIST_DEFAULTS.minLeftPct, whenBusy = AI_LIST_DEFAULTS.whenBusy, whenNone = AI_LIST_DEFAULTS.whenNone } = given;
	if (!Array.isArray(members) || members.length > AI_LIMITS.members) add('members', 'AI_VALUE_INVALID');
	else {
		members.forEach((member: unknown, index) => {
			if (typeof member !== 'string' || !ais.has(member)) add(`members[${index}]`, 'AI_MEMBER_UNKNOWN');
			else if (members.indexOf(member) !== index) add(`members[${index}]`, 'AI_MEMBER_TWICE');
		});
	}
	if (!wholeIn(minLeftPct, 0, AI_LIMITS.minLeftPct)) add('minLeftPct', 'AI_VALUE_INVALID');
	if (!oneOf(AI_WHEN_BUSY, whenBusy)) add('whenBusy', 'AI_VALUE_INVALID');
	if (!oneOf(AI_WHEN_NONE, whenNone)) add('whenNone', 'AI_VALUE_INVALID');
	if (problems.length > 0) return { spec: null, problems };
	return { spec: { members: members as string[], minLeftPct, whenBusy, whenNone } as AiListSpec, problems };
}

// ---------------------------------------------------------------- the name a step comes to

const texts = (value: unknown): string[] => (Array.isArray(value) ? value.filter((one): one is string => typeof one === 'string') : []);

/**
 * The name a step's settings come to: of `aiByLabel` the first, in the order written there, whose label the issue has, else `ai`.
 * `filled`: `ai` with its templates filled in. `labels`: the issue's.
 * ⚠ WHAT AN ISSUE OR A MODEL WROTE CHOOSES AMONG THE NAMES IN THE STEP, never one of its own (`AI_NOT_ALLOWED`).
 */
export function aiNameFor(config: Readonly<Record<string, unknown>>, filled: string, labels: unknown = []): { ok: true; name: string; byLabel: string | null } | { ok: false; code: 'AI_NOT_ALLOWED'; message: string } {
	const has = new Set(texts(labels).map(sameLabel));
	for (const pair of Array.isArray(config.aiByLabel) ? config.aiByLabel : []) {
		if (isRecord(pair) && typeof pair.label === 'string' && typeof pair.ai === 'string' && has.has(sameLabel(pair.label))) return { ok: true, name: pair.ai, byLabel: pair.label };
	}
	const name = filled.trim();
	if (typeof config.ai !== 'string' || !config.ai.includes('{{') || texts(config.aiFrom).includes(name)) return { ok: true, name, byLabel: null };
	return { ok: false, code: 'AI_NOT_ALLOWED', message: `The step may use ${texts(config.aiFrom).join(', ')}, and its ai came to something else: ${cutText(name.replace(/\s+/g, ' '), 48)}` };
}

// ---------------------------------------------------------------- choosing

/**
 * Why an AI was not used. `no-host`: no host in reach is on and has its program. `resting`: it failed a moment ago. `busy`: it could
 * be used, but its places, or the sessions it could work in, are taken. `held-up`: every run that uses it waits for an AI itself, one of
 * them for one that this run uses, so that waiting for it could go on for ever.
 * `installing`: no host has its program yet, and one is being given it. `signed-out`: its program says that nobody signed it in. The last three are for steps that ask for more than a name.
 */
export type AiPassReason = 'disabled' | 'deleted' | 'used-up' | 'no-host' | 'installing' | 'signed-out' | 'resting' | 'busy' | 'held-up' | 'mode-unsupported' | 'same-program' | 'step-unsupported';
/** A type, not an interface: a step keeps it as plain JSON. */
export type AiPassed = { name: string; why: AiPassReason };

/** One AI of a choice in its turn: `ai` when it may be tried, else why not. */
export type AiTurn = { name: string; ai: AiOne; why: null } | { name: string; ai: null; why: AiPassReason };

export interface AiPlan extends Omit<AiListSpec, 'members'> {
	/** The list the step named; null when it named one AI. */
	list: string | null;
	turns: AiTurn[];
}

/**
 * The AIs the name `name` stands for, in their order, and what is against each whatever the hosts are; null when nothing has that name.
 * `unusable`: what the step has against a program (a permission mode it lacks).
 */
export function planAis(name: string, records: readonly AiRecord[], unusable: (ai: AiOne) => AiPassReason | null = () => null): AiPlan | null {
	const byKey = new Map(records.map((record) => [record.key, record] as const));
	const named = byKey.get(name);
	if (!named) return null;
	const turnOf = (key: string): AiTurn => {
		const record = byKey.get(key);
		if (record?.kind !== 'ai') return { name: key, ai: null, why: 'deleted' };
		const why = record.enabled ? unusable(record) : 'disabled';
		return why === null ? { name: key, ai: record, why } : { name: key, ai: null, why };
	};
	if (named.kind === 'ai') return { ...AI_LIST_DEFAULTS, list: null, turns: [turnOf(name)] };
	const { members, ...how } = named.spec;
	return { ...how, list: name, turns: named.enabled ? members.map(turnOf) : [{ name, ai: null, why: 'disabled' }] };
}

/** What is known of one host for one AI. */
export interface AiHostFact {
	hostId: string;
	/** It is on, in reach, and may have the AI's program. */
	usable: boolean;
	/** What the account of that program has left there, 0 to 100; null when nobody measured it. */
	leftPct: number | null;
	/** Not usable only because it is not connected now, or was not heard yet: it may have the program and be back in a moment. */
	away?: boolean;
	/** Not usable only because the AI's program is still being installed there. */
	installing?: boolean;
	/** Its program says there that nobody signed it in. */
	signedOut?: boolean;
}

/** How long a pick waits for hosts that are only away, from when it began: a server that starts again hears its hosts one by one. */
export const AI_AWAY_WAIT_MS = 5 * 60_000;

/** On so many hosts an AI must have failed before it rests on all: on one, that host's sign-in may be the cause. */
export const AI_REST_EVERYWHERE = 2;

type AiClosed = 'signed-out' | 'used-up' | 'resting';

export interface AiHosts {
	/** Why the AI can be used on none of them; null when it can on some. */
	why: Extract<AiPassReason, 'no-host' | 'installing' | 'signed-out' | 'used-up' | 'resting'> | null;
	/** The usable hosts where it may not be used now. ⚠ ONE NOBODY MEASURED IS NOT AMONG THEM: unknown is not used up. */
	closed: Map<string, AiClosed>;
	/** A host that is only away could use it once it is back. */
	away: boolean;
	/** A host could use it once its program is installed there. */
	installing: boolean;
}

/** Where an AI may be used now. `restingOn`: the hosts where it is resting, in reach or not. */
export function aiHosts(facts: readonly AiHostFact[], minLeftPct: number, restingOn: ReadonlySet<string> = new Set()): AiHosts {
	const usable = facts.filter((fact) => fact.usable);
	const everywhere = restingOn.size >= AI_REST_EVERYWHERE;
	const closes = ({ hostId, leftPct, signedOut }: AiHostFact): AiClosed | null => {
		if (signedOut) return 'signed-out';
		if (leftPct !== null && leftPct <= minLeftPct) return 'used-up';
		return everywhere || restingOn.has(hostId) ? 'resting' : null;
	};
	const closed: AiHosts['closed'] = new Map();
	for (const fact of usable) {
		const reason = closes(fact);
		if (reason) closed.set(fact.hostId, reason);
	}
	const away = facts.some((fact) => fact.away === true && closes(fact) === null);
	const installing = facts.some((fact) => fact.installing === true && closes(fact) === null);
	const ends = { closed, away, installing };
	if (usable.length === 0) return { why: installing ? 'installing' : 'no-host', ...ends };
	if (closed.size < usable.length) return { why: null, ...ends };
	// The one that passes by itself first, then the one a person can do something about.
	const reasons = [...closed.values()];
	return { why: (['resting', 'signed-out'] as const).find((reason) => reasons.includes(reason)) ?? 'used-up', ...ends };
}

/**
 * What a step does once it tried every AI it may: one that is only busy comes free, so it is waited for whatever the list says. With one
 * that is `held-up` it ends, also when the list would wait: it is this run's end that lets the others go on.
 */
export function aiNoneLeft(passed: readonly AiPassed[], whenNone: AiListSpec['whenNone']): AiListSpec['whenNone'] {
	if (passed.some(({ why }) => why === 'busy')) return 'wait';
	return passed.some(({ why }) => why === 'held-up') ? 'stop' : whenNone;
}

const WHY_WORDS: Readonly<Record<AiPassReason, string>> = {
	disabled: 'switched off', deleted: 'deleted', 'used-up': 'used up', 'no-host': 'no host that is on has its program', installing: 'its program is still being installed', 'signed-out': 'nobody signed its program in', resting: 'resting after a failure', busy: 'no place or session is free',
	'held-up': 'the runs that use it wait for an AI this run uses, so it was not waited for',
	'mode-unsupported': 'its program lacks the permission mode', 'same-program': 'the same program', 'step-unsupported': 'its program cannot do this step',
};
/** The message of a step that found no AI: each with its reason. */
export function aiNoneMessage(name: string, passed: readonly AiPassed[]): string {
	return passed.length === 0 ? `No AI can be used: ${name} lists none` : `No AI can be used. ${passed.map((one) => `${one.name}: ${WHY_WORDS[one.why]}`).join('. ')}`;
}

/** A run whose step waits for one of the AIs `wants`, by id; a run has one for each of its steps that wait. */
export interface AiWait {
	runId: string;
	wants: readonly string[];
}

/**
 * Whether `runId` may wait for a place of the AI `aiId`, all of whose places are taken: some run that uses it can still come to its end
 * without this one. `users`: the runs that use each AI. `full`: whether every place of an AI is taken.
 *
 * ⚠ A RUN KEEPS WHAT IT HOLDS WHILE IT WAITS. So two may each wait for what the other holds, and so may ten in a row. A run can go on when
 * none of its steps waits, or when each that does waits for an AI with a place free or with a user that can go on.
 */
export function mayWaitForAi(runId: string, aiId: string, users: ReadonlyMap<string, ReadonlySet<string>>, waits: readonly AiWait[], full: (aiId: string) => boolean): boolean {
	const waiting = new Set([runId, ...waits.map((wait) => wait.runId)]);
	const comes = (id: string): boolean => !full(id) || [...(users.get(id) ?? [])].some((user) => !waiting.has(user));
	for (let found = true; found; ) {
		found = false;
		for (const one of waiting) {
			if (one === runId || !waits.every((wait) => wait.runId !== one || wait.wants.some(comes))) continue;
			waiting.delete(one);
			found = true;
		}
	}
	return comes(aiId);
}

// ---------------------------------------------------------------- who uses it

/** A step that names an AI or a list, by its key. */
export interface AiNaming {
	nodeId: string;
	name: string;
}

/** The names a step may come to, each once: its `ai`, or the ones a template chooses from, and those by label. */
function namesIn({ ai, aiFrom, aiByLabel }: Readonly<Record<string, unknown>>): string[] {
	if (typeof ai !== 'string') return [];
	const byLabel = Array.isArray(aiByLabel) ? aiByLabel.map((pair) => (isRecord(pair) ? pair.ai : null)) : [];
	return [...new Set(texts([...(ai.includes('{{') ? texts(aiFrom) : [ai]), ...byLabel]))];
}

type Steps = Pick<WorkflowDefinition, 'nodes' | 'blocks'>;

/**
 * The steps a definition runs, those of a block once for each call of it and by the id they have there. ⚠ A DEFINITION IS SAVED AS IT
 * WAS WRITTEN: what its blocks name is in none of its own nodes.
 */
function stepsOf({ nodes, blocks = [] }: Steps): Pick<WorkflowNode, 'id' | 'type' | 'config'>[] {
	return nodes.flatMap((node) => {
		const block = node.type === 'block.call' ? blocks.find(({ id }) => id === node.config.block) : undefined;
		return block ? block.nodes.map(({ id, type, config }) => ({ id: workflowBlockStepId(node.id, id), type, config })) : [node];
	});
}

/** The steps of a definition that name an AI or a list, once for each name. */
export function aiNamings(definition: Steps): AiNaming[] {
	return stepsOf(definition).flatMap(({ id, type, config }) => (AI_NAMING_TYPES.includes(type) ? namesIn(config).map((name) => ({ nodeId: id, name })) : []));
}

/** What the CLI of an AI can do besides being started in a session: judge without changing a file, and work without a screen. */
const STEP_PROGRAMS: Readonly<Record<string, readonly string[]>> = { 'agent.judge': ['claude', 'codex'], 'agent.run': ['claude'] };
/** Whether a step of `type` can use an AI of `program`. */
export function aiFitsStep(type: string, program: string): boolean {
	return STEP_PROGRAMS[type]?.includes(program) ?? true;
}

/** Something to tell whoever saves a workflow. ⚠ NEVER A REFUSAL: one from another scope, or one whose AI was deleted, must still be saved. */
export interface AiWarning extends AiNaming {
	/** Nothing has that name here; or it stands for no AI that this kind of step can use. */
	code: 'AI_UNKNOWN' | 'AI_STEP_UNSUPPORTED';
}

export function aiWarnings(definition: Steps, records: readonly AiRecord[]): AiWarning[] {
	const typeOf = new Map(stepsOf(definition).map(({ id, type }) => [id, type] as const));
	return aiNamings(definition).flatMap((naming): AiWarning[] => {
		const plan = planAis(naming.name, records);
		if (!plan) return [{ ...naming, code: 'AI_UNKNOWN' }];
		const ais = plan.turns.flatMap(({ ai }) => (ai ? [ai] : []));
		return ais.length > 0 && !ais.some(({ spec }) => aiFitsStep(typeOf.get(naming.nodeId) ?? '', spec.program)) ? [{ ...naming, code: 'AI_STEP_UNSUPPORTED' }] : [];
	});
}

/** Whether the name `name` still stands for an AI that is on, once `without` is off or gone. */
export function aiLeftWithout(name: string, records: readonly AiRecord[], without: string): boolean {
	return planAis(name, records.filter(({ key }) => key !== without))?.turns.some(({ ai }) => ai !== null) ?? false;
}
