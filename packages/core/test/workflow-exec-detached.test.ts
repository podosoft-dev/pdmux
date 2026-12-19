import { describe, expect, it } from 'vitest';

import { parseWorkflow, WORKFLOW_SCHEMA } from '../src/index';

/** A `host.exec` that runs as a job of its host (`detached`): what a save takes. */
type Json = Record<string, unknown>;
const HOST = '11111111-1111-4111-8111-111111111111';
const at = { position: { x: 0, y: 0 } };
const command = (id: string, config: Json): Json => ({ id, type: 'host.exec', config: { hostId: HOST, command: 'suite', ...config }, ...at });

function codes(config: Json, inCleanup = false): Array<[string, string]> {
	const parsed = parseWorkflow({
		schema: WORKFLOW_SCHEMA, name: 'Long', inputs: [],
		nodes: [{ id: 'start', type: 'trigger.manual', config: {}, ...at }, command('work', inCleanup ? {} : config), ...(inCleanup ? [{ id: 'after', type: 'cleanup.start', config: {}, ...at }, command('tidy', config)] : [])],
		edges: [{ id: 'a', from: 'start', to: 'work', when: 'success' }, ...(inCleanup ? [{ id: 'b', from: 'after', to: 'tidy', when: 'success' }] : [])],
	});
	return parsed.ok ? [] : parsed.issues.map((issue) => [issue.code, issue.path.replace(/^nodes\[\d+\]\.config\.?/, '')]);
}

describe('a command that runs detached', () => {
	it('[TC-PDAUTO-520] says how long it may run, up to four hours, and has no other limit', () => {
		for (const timeLimitMinutes of [1, 240]) expect(codes({ detached: true, timeLimitMinutes })).toEqual([]);
		expect(codes({ detached: true })).toEqual([['FIELD_REQUIRED', 'timeLimitMinutes']]);
		for (const timeLimitMinutes of [0, 241, '{{ inputs.limit }}']) expect(codes({ detached: true, timeLimitMinutes }).map(([, path]) => path), String(timeLimitMinutes)).toContain('timeLimitMinutes');
		expect(codes({ detached: true, timeLimitMinutes: 60, execTimeoutMs: 5_000 })).toEqual([['EXEC_DETACHED_LIMIT', 'execTimeoutMs']]);
	});

	it('[TC-PDAUTO-520] a command that does not is as it was, and takes no limit in minutes', () => {
		expect(codes({ execTimeoutMs: 5_000 })).toEqual([]);
		expect(codes({ detached: false, execTimeoutMs: 5_000 })).toEqual([]);
		expect(codes({ timeLimitMinutes: 60 })).toEqual([['EXEC_DETACHED_LIMIT', 'timeLimitMinutes']]);
	});

	it('[TC-PDAUTO-523] a clean-up refuses it', () => {
		expect(codes({}, true)).toEqual([]);
		expect(codes({ detached: true, timeLimitMinutes: 60 }, true)).toEqual([['CLEANUP_DETACHED', 'detached']]);
	});
});
