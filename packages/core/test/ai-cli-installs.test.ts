import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { AI_CLI_IDS, AI_CLI_OLDEST, aiCliProblems, aiCliReach, isAiCliId, type AiCliId } from '../src/index.js';

const codes = (programId: AiCliId, version: string): string[] => aiCliProblems(programId, { version, targets: [] }).map(({ code }) => code);

describe('[TC-PDHOST-117] the version of an AI CLI', () => {
	it('[TC-PDHOST-117] is three numbers for each of the four, and nothing else', () => {
		expect([...AI_CLI_IDS]).toEqual(['claude', 'codex', 'opencode']);
		expect(isAiCliId('gemini')).toBe(false);
		expect([isAiCliId('claude'), isAiCliId('agy'), isAiCliId('toString')]).toEqual([true, false, false]);
		for (const id of AI_CLI_IDS) {
			for (const version of ['latest', 'stable', '', '2', '2.1', '2.1.357.1', 'v2.1.357', '2.1.357-beta.1', '2.1.357+1', ' 2.1.357', '2.1.357\n', '02.1.357', '2.1.x', '../1.2.3', '1.2.3/../9.9.9', '1.2.3?a', '1.2.1234567']) {
				expect([id, version, codes(id, version)]).toEqual([id, version, ['AI_CLI_VERSION_INVALID']]);
			}
		}
	});

	it('[TC-PDAGENT-572] is refused below the first that leaves itself and a person\'s own CLI alone', () => {
		expect(AI_CLI_OLDEST).toEqual({ claude: '2.1.118', codex: '0.145.0', opencode: '1.19.0' });
		for (const id of AI_CLI_IDS) expect([id, codes(id, AI_CLI_OLDEST[id])]).toEqual([id, []]);
		const below: Record<AiCliId, string[]> = { claude: ['1.9.999', '2.0.999', '2.1.89', '2.1.117'], codex: ['0.99.0', '0.144.999'], opencode: ['0.99.99', '1.2.27', '1.18.35'] };
		for (const id of AI_CLI_IDS) for (const version of below[id]) expect([id, version, codes(id, version)]).toEqual([id, version, ['AI_CLI_VERSION_TOO_OLD']]);
	});

	it('[TC-PDAGENT-572] the agent has the same first versions in its own table', () => {
		const table = readFileSync(new URL('../../../agent/internal/aicli/table.go', import.meta.url), 'utf8');
		const own = [...table.matchAll(/"(\w+)":\s+\{command: "\w+", oldest: \[\]int\{(\d+), (\d+), (\d+)\}/g)].map(([, id, ...numbers]) => [id, numbers.join('.')]);
		expect(Object.fromEntries(own)).toEqual(AI_CLI_OLDEST);
	});

	it('[TC-PDHOST-117] is one the product takes', () => {
		const takes = (id: AiCliId, versions: string[]): [string, boolean][] => versions.map((version) => [version, codes(id, version).length === 0]);
		expect(takes('claude', ['2.1.117', '2.1.118', '2.2.0', '3.0.0'])).toEqual([['2.1.117', false], ['2.1.118', true], ['2.2.0', true], ['3.0.0', true]]);
		expect(takes('opencode', ['1.18.35', '1.19.0', '1.19.6', '2.0.0', '2.6.7'])).toEqual([['1.18.35', false], ['1.19.0', true], ['1.19.6', true], ['2.0.0', false], ['2.6.7', false]]);
		expect(codes('opencode', '2.6.7')).toEqual(['AI_CLI_VERSION_UNSUPPORTED']);
		expect(codes('codex', '0.180.0')).toEqual([]);
	});

	it('[TC-PDHOST-117] and where it goes is held to the limits of a credential', () => {
		const targets = (list: { tag: string }[]): string[] => aiCliProblems('codex', { version: '0.180.0', targets: list }).map(({ code }) => code);
		expect(targets(Array.from({ length: 16 }, (_, at) => ({ tag: `t${at}` })))).toEqual([]);
		expect(targets(Array.from({ length: 17 }, (_, at) => ({ tag: `t${at}` })))).toEqual(['AI_CLI_TARGETS_TOO_MANY']);
		for (const bad of [[{ tag: ' ' }], [{ tag: 'a' }, { tag: 'a' }], [{ tag: 'x'.repeat(33) }], [{ tag: 'a\0' }]]) expect(targets(bad)).toEqual(['AI_CLI_TARGETS_INVALID']);
	});
});

describe('[TC-PDHOST-120] which hosts an AI CLI reaches', () => {
	it('[TC-PDHOST-120] the host itself comes before its tags, and one a desktop app shares gets none', () => {
		const host = { id: 'h1', tags: ['build', 'gpu'], eligible: true };
		expect(aiCliReach([{ tag: 'gpu' }], host)).toBe('tag');
		expect(aiCliReach([{ tag: 'gpu' }, { hostId: 'h1' }], host)).toBe('host');
		expect(aiCliReach([{ tag: 'other' }, { hostId: 'h2' }], host)).toBeNull();
		expect(aiCliReach([], host)).toBeNull();
		expect(aiCliReach([{ tag: 'gpu' }, { hostId: 'h1' }], { ...host, eligible: false })).toBeNull();
	});
});
