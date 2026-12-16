/**
 * What an AI CLI left running when it went back to its prompt, and who has to wait for it.
 *
 * Claude Code runs subagents and some skills in the background: its turn ends, the session reads
 * `idle`, and the CLI goes on by itself once a result comes back. An idle session with a subagent
 * at work is therefore neither done nor free: its subagent's next tool call makes it busy, and the
 * agent refuses a prompt sent there (`NOT_READY`).
 *
 * ⚠ NO COUNT IS "UNKNOWN", NOT "SOMETHING RUNS". A host without the CLI's hooks, an older agent,
 * Codex and opencode never send one, and everything here reads them as it did before there was a
 * count: idle is idle.
 */

/** The protocol's `muxBackground`, structurally. */
export interface BackgroundCount {
	/** Subagents and the CLI's own workflows: they end by themselves and wake the CLI. */
	agents: number;
	/** Commands, monitors and every other kind: they may never end (a dev server). */
	others: number;
}

/**
 * What a step waits for beside the turn: `agents`, `all` (commands and monitors included), or `none`,
 * the first idle whatever is left.
 */
export const WAIT_BACKGROUND = ['agents', 'all', 'none'] as const;
export type WaitBackground = (typeof WAIT_BACKGROUND)[number];

/** What a step without the field does, also one saved before the field existed. */
export const WAIT_BACKGROUND_DEFAULT: WaitBackground = 'agents';

/** A node's `waitBackground`, the default where it has none. */
export function waitBackground(config: Record<string, unknown>): WaitBackground {
	return WAIT_BACKGROUND.find((value) => value === config.waitBackground) ?? WAIT_BACKGROUND_DEFAULT;
}

type Activity = { state: string; background?: BackgroundCount | undefined } | null | undefined;

/** How many tasks of the kinds `wait` names an idle CLI left running; 0 when none, or when nobody said. */
export function backgroundLeft(activity: Activity, wait: WaitBackground): number {
	if (wait === 'none' || activity?.state !== 'idle' || !activity.background) return 0;
	return activity.background.agents + (wait === 'all' ? activity.background.others : 0);
}
