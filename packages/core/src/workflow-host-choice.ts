/**
 * Choosing the host a run takes, when it is not plain which one it should be: what `session.look`, the `prefer` of a
 * `session.pick` and the `choicesFrom` of an `agent.judge` share (docs/WORKFLOWS.md §4.2).
 *
 * ⚠ IT CHOOSES AN ORDER AND NEVER A SESSION. A look sees what the pick after it may take, and a script or a model says which
 * of those to try first. What may be taken at all is the pick's own rule, whatever they answer.
 */

/** Where a `session.look` goes: the first host is plain, it is not, or no host has a session to take. */
export const LOOK_BRANCHES = ['clear', 'unclear', 'none'] as const;
export type LookBranch = (typeof LOOK_BRANCHES)[number];

/**
 * Why the first host is not plain. `unknown`: what its account has left was never measured, or long ago. `close`: the next
 * account has about as much left. `busy`: the host is too busy to start an AI CLI on.
 */
export const LOOK_UNCLEAR = ['unknown', 'close', 'busy'] as const;
export type LookUnclear = (typeof LOOK_UNCLEAR)[number];

/** How far apart, in percentage points, what two accounts have left may be and still count as close. */
export const LOOK_CLOSE_PCT = { min: 0, max: 50, default: 10 } as const;

/** Most hosts a look lists. Fewer where their JSON would not fit one argument of a command (`COMMAND_ARG_MAX`). */
export const LOOK_HOSTS_MAX = 50;

/** The one branch of an `agent.judge` that chooses among a look's hosts. Which host it chose is in its output. */
export const JUDGE_HOST_BRANCH = 'decided';

/** The longest `prefer` of a `session.pick`, as written. */
export const PICK_PREFER_MAX = 4_000;

/**
 * How long a session that a failed or cancelled run opened, and left with a program in it, is kept: `closeLeftAfterHours` of the
 * `session.pick` that opened it. 0 keeps it until somebody ends it.
 */
export const PICK_CLOSE_LEFT_HOURS = { min: 0, max: 168, default: 24 } as const;

/** The branch a look takes for how many hosts it found and why the first of them is not plain. */
export function lookBranch(count: number, unclear: readonly unknown[]): LookBranch {
	if (count === 0) return 'none';
	return unclear.length > 0 ? 'unclear' : 'clear';
}

/** Why a `session.pick` may not have `open`, each at the field to change. */
export function openIssues(config: Record<string, unknown>): { field: string; code: string; message: string }[] {
	if (config.open !== true) {
		return config.closeLeftAfterHours === undefined ? [] : [{ field: 'closeLeftAfterHours', code: 'PICK_CLOSE_LEFT_NEEDS_OPEN', message: 'closeLeftAfterHours is about the sessions that open makes: it goes with open only' }];
	}
	return [
		...(config.want === 'shell' ? [] : [{ field: 'open', code: 'PICK_OPEN_SHELL_ONLY', message: 'open makes an empty shell: it goes with want shell only' }]),
		...(config.maxPerHost === undefined ? [{ field: 'maxPerHost', code: 'PICK_OPEN_NEEDS_LIMIT', message: 'open needs maxPerHost: how many sessions this workflow may hold on one host' }] : []),
		...(config.offered === 'chosen' ? [{ field: 'open', code: 'PICK_OPEN_CONTRADICTS', message: 'offered chosen takes only sessions a person chose, and open makes one nobody did: leave one of them out' }] : []),
	];
}
