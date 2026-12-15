/**
 * What a caller may hand a trace, judged before anything recurses over it or writes it out.
 *
 * ⚠ ONE WALK, NO RECURSION, FIRST. A value nested sixty thousand deep is 118 KiB of text, and `JSON.stringify` of it spent two
 * seconds of the server's thread and ended in a stack overflow (a 500) before the trace's own clock had started. So the first
 * thing done with what a caller gave is this walk: an explicit stack, a count of bytes, values and depth, and the first bound
 * passed ends it. Nothing stringifies or recurses over caller data until it has passed.
 */
import { jsonBytes } from './workflow-template.js';

export const CALLER_LIMITS = {
	/** Bytes of the JSON encoding of everything the caller gave. */
	bytes: 256 * 1024,
	/** Values (every string, number, flag, list and object) in it. */
	values: 50_000,
	/** How deep lists and objects nest. */
	depth: 32,
} as const;

export type CallerCheck = { ok: true; bytes: number; values: number } | { ok: false; reason: 'bytes' | 'values' | 'depth' };

export function inspectCaller(value: unknown, limits: { bytes: number; values: number; depth: number } = CALLER_LIMITS): CallerCheck {
	let bytes = 0;
	let values = 0;
	const stack: Array<[unknown, number]> = [[value, 1]];
	while (stack.length > 0) {
		const [item, depth] = stack.pop()!;
		values += 1;
		if (values > limits.values) return { ok: false, reason: 'values' };
		if (typeof item === 'string') {
			// A string longer than the bound is over it without being read.
			if (item.length > limits.bytes || (bytes += 2 + jsonBytes(item)) > limits.bytes) return { ok: false, reason: 'bytes' };
		} else if (typeof item === 'number') {
			// ⚠ ITS REAL LENGTH AS WRITTEN (`-1.2345678901234567e-7` is 22 bytes), not a flat guess: a list of numbers is the cheapest way to spend.
			bytes += 1 + String(item).length;
		} else if (typeof item === 'boolean' || item === null || item === undefined) {
			bytes += 6;
		} else if (Array.isArray(item)) {
			if (depth > limits.depth) return { ok: false, reason: 'depth' };
			bytes += 2 + item.length;
			if (item.length > limits.values) return { ok: false, reason: 'values' };
			for (const inner of item) stack.push([inner, depth + 1]);
		} else if (typeof item === 'object') {
			if (depth > limits.depth) return { ok: false, reason: 'depth' };
			const keys = Object.keys(item);
			bytes += 2 + keys.length * 4;
			if (keys.length > limits.values) return { ok: false, reason: 'values' };
			for (const key of keys) {
				if (key.length > limits.bytes || (bytes += jsonBytes(key)) > limits.bytes) return { ok: false, reason: 'bytes' };
				stack.push([(item as Record<string, unknown>)[key], depth + 1]);
			}
		} else bytes += 5;
		if (bytes > limits.bytes) return { ok: false, reason: 'bytes' };
	}
	return { ok: true, bytes, values };
}
