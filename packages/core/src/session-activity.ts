/**
 * What a terminal is doing, as its host's agent judged it, reduced to what a
 * screen needs to say about it.
 *
 * ⚠ THE AGENT'S STATES ARE AN OPEN VOCABULARY. `muxActivity.state` is a string on
 * the wire so that an agent newer than this dashboard can add one; a state this
 * package has never heard of must read as "something is running that we cannot
 * name", never as a free terminal. Claiming a session is free when it is not is
 * the one mistake here that costs somebody their work: they type into it.
 *
 * ⚠ NO ACTIVITY IS NOT "NOTHING RUNNING". An older agent, a platform without a
 * process table, or a session nobody has looked at yet all arrive without one,
 * and every function here answers `null` for them — the screen then says nothing.
 */
import { sessionRun, type SessionRun } from './run-tags.js';
import { relativeAge, type RelativeAge } from './time.js';
import type { GridHost, GridSession, TerminalSlot } from './terminal-grid.js';

/** The protocol's `muxActivity`, structurally. */
export interface SessionActivity {
	state: string;
	source?: string;
	/** The AI CLI profile that owns the terminal (`claude`, `codex`, …). */
	profile?: string;
	/** The foreground program's name. */
	program?: string;
	/** Unix seconds the session entered `state`. */
	since?: number;
	lastOutputAt?: number;
	humanInputAt?: number;
	model?: string;
	effort?: string;
}

/**
 * How a screen should present a session.
 *
 * - `working` — an AI CLI is running a task.
 * - `attention` — an AI CLI is waiting for a person (a permission or a question).
 * - `ready` — an AI CLI is at its prompt with nothing to do.
 * - `typing` — somebody has text in an AI CLI's prompt and has not sent it.
 * - `ai` — an AI CLI whose state this agent could not read.
 * - `program` — something other than an AI CLI holds the terminal.
 * - `free` — a shell prompt with nothing running.
 */
export type ActivityTone = 'working' | 'attention' | 'ready' | 'typing' | 'ai' | 'program' | 'free';

export interface ActivityView {
	tone: ActivityTone;
	/** The agent's state, as sent. */
	state: string;
	/** The AI CLI's display name, or the program's; null for a free shell. */
	program: string | null;
	ai: boolean;
	model: string | null;
	effort: string | null;
	/** How long the session has been in this state. `known: false` when the agent did not say. */
	age: RelativeAge;
}

/** Display names of the AI CLIs the agent ships profiles for; anything else shows its id. */
const AI_NAMES: Readonly<Record<string, string>> = {
	claude: 'Claude',
	codex: 'Codex',
	opencode: 'opencode',
	gemini: 'Gemini',
};

/** The name a screen gives an AI CLI profile. */
export function aiProgramName(profile: string): string {
	return AI_NAMES[profile] ?? profile;
}

const AI_TONES: Readonly<Record<string, ActivityTone>> = {
	busy: 'working',
	waiting: 'attention',
	idle: 'ready',
	draft: 'typing',
};

function text(value: unknown): string | null {
	return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/**
 * The "now" a host's own times are told from, in epoch milliseconds: the time of its last report (`reportedAt`, epoch
 * seconds). ⚠ NOT THE READER'S: a session's `since` is by the host's clock, so on a host three minutes behind, a question
 * that opened a moment ago would read as three minutes old. `now`, the reader's, where the server does not say (an older one).
 */
export function hostNow(reportedAt: number | null | undefined, now: number): number {
	return typeof reportedAt === 'number' ? reportedAt * 1000 : now;
}

/** What a screen says about one session's activity; null when there is nothing it may claim. `now`: the host's (`hostNow`). */
export function describeActivity(activity: SessionActivity | null | undefined, now: number): ActivityView | null {
	if (!activity || typeof activity.state !== 'string') return null;
	const profile = text(activity.profile);
	const age = relativeAge(activity.since, now, Number.POSITIVE_INFINITY);
	if (profile) {
		return {
			tone: AI_TONES[activity.state] ?? 'ai',
			state: activity.state,
			program: aiProgramName(profile),
			ai: true,
			model: text(activity.model),
			effort: text(activity.effort),
			age,
		};
	}
	const program = text(activity.program);
	if (activity.state === 'shell') {
		return { tone: 'free', state: activity.state, program: null, ai: false, model: null, effort: null, age };
	}
	// `program`, or a state this package does not know: something holds the
	// terminal. Without a name there is nothing honest to show.
	if (!program) return null;
	return { tone: 'program', state: activity.state, program, ai: false, model: null, effort: null, age };
}

/**
 * The live session a slot shows, by the same identity rules `resolveSessionSlot`
 * uses: a native session by its UUID, a tmux session by its id, otherwise by name.
 */
export function slotSession(slot: TerminalSlot, hosts: readonly GridHost[]): GridSession | null {
	if (slot.kind === 'shell') return null;
	const sessions = hosts.find((host) => host.id === slot.hostId)?.sessions ?? [];
	if (slot.backend === 'native') {
		const match = slot.sessionId
			? sessions.find((session) => session.backend === 'native' && session.sessionId === slot.sessionId)
			: sessions.find((session) => session.backend === 'native' && session.name === slot.session);
		return match ?? null;
	}
	if (slot.tmuxId) return sessions.find((session) => session.backend !== 'native' && session.tmuxId === slot.tmuxId) ?? null;
	return sessions.find((session) => session.backend !== 'native' && session.name === slot.session) ?? null;
}

/** The activity of the session a slot shows; null when the host did not report one. */
export function slotActivity(slot: TerminalSlot, hosts: readonly GridHost[]): SessionActivity | null {
	return slotSession(slot, hosts)?.activity ?? null;
}

/**
 * The run chip and tags of the session a slot shows; null when no run holds it. ⚠ NONE FOR AN OFFLINE HOST: the
 * session list says nothing of a run on one (`managedSessions`), and the pane must agree with it.
 */
export function slotRun(slot: TerminalSlot, hosts: readonly GridHost[]): SessionRun | null {
	if (hosts.find((host) => host.id === slot.hostId)?.online === false) return null;
	return sessionRun(slotSession(slot, hosts)?.automation?.lease);
}

/** How many of a host's sessions are in each tone a person acts on. */
export interface ActivityCounts {
	working: number;
	attention: number;
	free: number;
}

/** Counts a host's sessions for its card. Sessions without an activity are in none of them. */
export function countActivity(sessions: readonly GridSession[] | undefined, now: number): ActivityCounts {
	const counts: ActivityCounts = { working: 0, attention: 0, free: 0 };
	for (const session of sessions ?? []) {
		const view = describeActivity(session.activity, now);
		if (view?.tone === 'working') counts.working++;
		else if (view?.tone === 'attention') counts.attention++;
		else if (view?.tone === 'free') counts.free++;
	}
	return counts;
}

/** A session with a shell prompt and nothing running: one a person can safely type a new task into. */
export function isFreeSession(session: GridSession, now: number): boolean {
	return describeActivity(session.activity, now)?.tone === 'free';
}

/**
 * Where a session stands for the person looking at it, in four words (2026-12 redesign): it needs
 * them, it is working, it finished (an AI waiting for the next prompt, with or without an unsent
 * text in its input box), or it is idle (a shell, a program, or nothing reported). Every surface that names a session's state — the pane head, the
 * list column, the phone's sheet and home, the dashboard — words it from this, so one session
 * cannot read "done" in a list and "ready" in its pane.
 */
export type SessionPhase = 'needs' | 'working' | 'done' | 'idle';

export const SESSION_PHASES: readonly SessionPhase[] = ['needs', 'working', 'done', 'idle'];

export function sessionPhase(activity: { tone: ActivityTone } | null | undefined): SessionPhase {
	switch (activity?.tone) {
		case 'attention':
			return 'needs';
		case 'working':
			return 'working';
		// An agent says `draft` only when no turn runs: text in the box is nobody's work, however long it stays.
		case 'typing':
		case 'ready':
			return 'done';
		default:
			return 'idle';
	}
}
