/**
 * `retry.pending` of a `host.exec`: the exit codes with which a command says "not finished yet".
 *
 * A command that starts something slow and then only asks after it (a build, a review, somebody's turn) has two answers that
 * are no failure: it is done, or it is not done yet. Before this the second one could only be a failure that was tried again,
 * with its count of attempts, its growing waits and its notices. An answer listed here is not an attempt that failed: the same
 * command runs again after `everySec`, until it says something else or `limitMinutes` have passed since the first call.
 */
import { EXEC_EXIT_CODES_MAX, EXEC_EXIT_MAX, execExitCodes, execOutcomes } from './workflow-exec.js';

export interface ExecPending {
	/** The exit codes that mean "not finished yet". */
	exitCodes: number[];
	/** How long after such an answer the command runs again. Always the same. */
	everySec: number;
	/** How long after the first call that answered so the step gives up. */
	limitMinutes: number;
}

/**
 * ⚠ THE TWO TOGETHER BOUND WHAT ONE STEP CAN DO TO A HOST: a call every 30 seconds for seven days, as long as a `delay` waits,
 * is 20 160 commands. An hour is the longest wait that still reads as "it looks from time to time".
 */
export const EXEC_PENDING_EVERY_SEC = { min: 30, max: 60 * 60 } as const;
export const EXEC_PENDING_LIMIT_MINUTES = { min: 1, max: 7 * 24 * 60 } as const;

const SHAPE = `retry.pending is { exitCodes: 1 to ${EXEC_EXIT_CODES_MAX} codes from 1 to ${EXEC_EXIT_MAX}, everySec: ${EXEC_PENDING_EVERY_SEC.min}..${EXEC_PENDING_EVERY_SEC.max}, limitMinutes: ${EXEC_PENDING_LIMIT_MINUTES.min}..${EXEC_PENDING_LIMIT_MINUTES.max} }`;

function within(value: unknown, { min, max }: { min: number; max: number }): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A `retry.pending` as written on a node of `type`, read; or why it may not be used, in a sentence that says what to write. */
export function readExecPending(value: unknown, type: string, config: Record<string, unknown>): { ok: true; pending: ExecPending } | { ok: false; message: string } {
	const no = (message: string): { ok: false; message: string } => ({ ok: false, message });
	if (type !== 'host.exec') return no('Only a command (host.exec) says by its exit code that it is not finished: no other step takes retry.pending');
	if (!isRecord(value) || Object.keys(value).some((key) => key !== 'exitCodes' && key !== 'everySec' && key !== 'limitMinutes')) return no(SHAPE);
	const { exitCodes, everySec, limitMinutes } = value;
	if (Array.isArray(exitCodes) && exitCodes.includes(0)) return no('Exit code 0 is a command that did well, so it cannot mean "not finished yet": give another code to retry.pending');
	if (!Array.isArray(exitCodes) || exitCodes.length === 0 || exitCodes.length > EXEC_EXIT_CODES_MAX) return no(SHAPE);
	if (!exitCodes.every((code) => within(code, { min: 1, max: EXEC_EXIT_MAX })) || !within(everySec, EXEC_PENDING_EVERY_SEC) || !within(limitMinutes, EXEC_PENDING_LIMIT_MINUTES)) return no(SHAPE);
	if (everySec > limitMinutes * 60) return no('retry.pending asks again after everySec, and limitMinutes is over before that: make the limit longer or the wait shorter');
	const taken = execOutcomes(config).find((outcome) => execExitCodes(outcome.when).some((code) => exitCodes.includes(code)));
	if (taken) return no(`Outcome ${taken.name} is taken by an exit code that retry.pending lists too. A code says one thing: take it out of one of them`);
	return { ok: true, pending: { exitCodes: [...new Set<number>(exitCodes)], everySec, limitMinutes } };
}
