/**
 * Personal notices: what pdmux tells the person in front of a client (a desktop app's OS
 * notification, a browser notification, later a phone's push), as opposed to the operator
 * events in `notify-events.ts`, which administrators route to chat targets.
 *
 * One source in the API, one feed every client reads (`GET /notifications`), a presenter per
 * platform. `docs/NOTIFICATIONS.md` is the design.
 *
 * Like the operator events, the kind names are a contract: a device's saved settings name
 * them. Add, do not rename.
 */
import { backgroundLeft, type BackgroundCount } from './background-work.js';

export const PERSONAL_NOTICE_KINDS = [
	'session.waiting',
	'session.finished',
	'note.waiting',
	'workflow.approval.requested',
	'session.notification',
] as const;
export type PersonalNoticeKind = (typeof PERSONAL_NOTICE_KINDS)[number];

/**
 * ⚠ NEVER SENT TO THE OPERATOR NOTIFIER. A saved operator rule such as `session.*` would
 * start messaging a chat for every finished turn and every bell a program rang.
 */
export const PERSONAL_ONLY_KINDS = ['session.finished', 'session.notification'] as const;
export type PersonalOnlyKind = (typeof PERSONAL_ONLY_KINDS)[number];

export function isPersonalNoticeKind(value: unknown): value is PersonalNoticeKind {
	return typeof value === 'string' && (PERSONAL_NOTICE_KINDS as readonly string[]).includes(value);
}

export function isPersonalOnlyKind(value: unknown): value is PersonalOnlyKind {
	return typeof value === 'string' && (PERSONAL_ONLY_KINDS as readonly string[]).includes(value);
}

export const PERSONAL_NOTICE_LOCALES = ['en', 'ko'] as const;
export type PersonalNoticeLocale = (typeof PERSONAL_NOTICE_LOCALES)[number];

export interface PersonalNoticeText {
	title: string;
	body: string;
}

export interface PersonalNoticeSession {
	/** The session engine's id (`sessionId` for native, `tmuxId` for tmux), else its name. */
	key: string;
	name: string;
	/** The AI program in it, when the agent recognised one. */
	program?: string;
}

/**
 * One item of the feed.
 *
 * ⚠ NAMES AND STATES ONLY, as for an operator notice: it ends up on a lock screen. The one
 * exception is `session.notification`, whose title and body are what the program in the
 * session asked the terminal to show, as plain text and capped; they never leave the feed.
 */
export interface PersonalNotice {
	/** Unique across servers (a UUID): the desktop relays a server's items under the same id. */
	id: string;
	kind: PersonalNoticeKind;
	/** ISO time the API produced it. */
	at: string;
	hostId: string | null;
	hostName: string | null;
	session: PersonalNoticeSession | null;
	/** A path on this web app (`/terminals`, `/workflows/runs/<id>`), or on the connected server when `opens` is `server`. */
	url: string;
	/**
	 * `server`: `url` is a page of the server the desktop app is connected to (a relayed
	 * approval: the desktop's own workspace has no workflows), opened in the default browser.
	 * Absent: a page of this app.
	 */
	opens?: 'server';
	/** For `session.notification`: how the program raised it (`osc9`, `osc777`, `osc99`, `bell`; open). */
	source?: string;
	text: Record<PersonalNoticeLocale, PersonalNoticeText>;
}

/** `GET /notifications?after=<cursor>`. */
export interface PersonalNoticePage {
	items: PersonalNotice[];
	cursor: string;
	/**
	 * Ids of items taken back since the cursor: what they were about is over (the note was read). A client closes
	 * what it still shows of them. Absent when there are none, and from an older server.
	 */
	withdrawn?: string[];
}

/** How long a session must have worked before going idle reads as "finished". */
export const SESSION_FINISHED_MIN_BUSY_MS = 10_000;

/** What the API remembers about one session between beats, for `session.finished`. */
export interface FinishMark {
	/** The session engine's id, so a restarted session under the same name starts over. */
	key: string;
	/** When the current busy period began, or null while the session is not busy. */
	busySince: number | null;
	/**
	 * The turn ended and subagents work on: the work that began at `busySince` has not ended,
	 * whatever the session shows until they have (it wakes, it asks, somebody types).
	 */
	open?: true;
}

export interface FinishStep {
	mark: FinishMark;
	/** The busy period that just ended in idle, when it lasted long enough to report. */
	finished: { busyMs: number } | null;
}

/**
 * One beat of a session through the "finished" detector: busy for at least
 * `SESSION_FINISHED_MIN_BUSY_MS`, then idle, reports once.
 *
 * - First sight (no `previous`, or a different engine id) reports nothing: after an API
 *   restart a session that is idle now may have finished hours ago.
 * - Only busy → idle counts. Waiting → idle is a person answering, not work finishing, and
 *   busy → waiting is `session.waiting`'s to say.
 * - The busy period starts at the agent's `since` when it gives one, else at the first beat
 *   that showed it busy; it ends at the idle state's `since`, else now.
 * - An idle session whose subagents still work has not finished (`background-work.ts`): the
 *   notice waits for the idle that has none left and goes out once, for the whole work. What
 *   may never end (a command, a dev server) holds nothing back, and a host that does not say
 *   what is left is reported at the first idle.
 */
export function stepFinished(
	previous: FinishMark | undefined,
	key: string,
	activity: { state: string; since?: number; background?: BackgroundCount | undefined } | null | undefined,
	now: number,
): FinishStep {
	const known = previous !== undefined && previous.key === key;
	const state = activity?.state ?? null;
	const open = known && previous.open === true && previous.busySince !== null;
	if (open && (state === 'busy' || state === 'waiting' || state === 'draft')) return { mark: previous, finished: null };
	if (state === 'busy') {
		const reported = activity?.since !== undefined ? activity.since * 1000 : null;
		const busySince = reported ?? (known && previous.busySince !== null ? previous.busySince : now);
		return { mark: { key, busySince }, finished: null };
	}
	if (state === 'idle' && known && previous.busySince !== null) {
		if (backgroundLeft(activity, 'agents') > 0) return { mark: { key, busySince: previous.busySince, open: true }, finished: null };
		const endedAt = activity?.since !== undefined ? activity.since * 1000 : now;
		const busyMs = endedAt - previous.busySince;
		return { mark: { key, busySince: null }, finished: busyMs >= SESSION_FINISHED_MIN_BUSY_MS ? { busyMs } : null };
	}
	// Waiting, draft or anything else ends the busy period without a report. Waiting keeps
	// nothing either: the next busy period after an answer is a new one.
	return { mark: { key, busySince: null }, finished: null };
}
