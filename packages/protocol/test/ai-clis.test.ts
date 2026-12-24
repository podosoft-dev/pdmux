import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
	AI_CLIS_MAX,
	AI_CLI_FILES_MAX,
	agentAiCliStateSchema,
	agentAiClisSchema,
	agentDownstreamSchema,
	agentHelloSchema,
	agentUpstreamSchema,
} from '../src/index.js';

const syncId = '7b2f9c10-4d3e-4a5b-9c6d-1e2f3a4b5c6d';
const revision = '5d6e7f80-1a2b-4c3d-8e4f-5a6b7c8d9e0f';
const hello = { protocolVersion: 1, agentVersion: '0.1.60', hostname: 'build-1', os: 'linux', arch: 'amd64' };
const file = { platform: 'linux-x64', url: 'https://downloads.example.com/one', digest: `sha256:${'0a'.repeat(32)}`, size: 10, unpackedSize: 10 };
const item = { programId: 'claude', version: '1.2.3', revision, command: 'claude', unpack: 'none', entry: 'claude', launcher: { args: [], env: [] }, files: [file] };
const takes = (change: Record<string, unknown>): boolean => agentAiClisSchema.safeParse({ syncId, items: [{ ...item, ...change }] }).success;

/** The contract as a peer from before a frame has it: every other frame, unchanged. */
function without(union: typeof agentUpstreamSchema | typeof agentDownstreamSchema, type: string) {
	const options = (union.options as z.ZodObject<{ type: z.ZodLiteral<string> }>[]).filter((one) => one.shape.type.value !== type);
	expect(options).toHaveLength(union.options.length - 1);
	return z.discriminatedUnion('type', options as never);
}

describe('[TC-PDHOST-121] the AI CLI frames beside a peer from before them', () => {
	it('[TC-PDHOST-121] an agent that does not say so installs none, and that stays absent', () => {
		expect(agentHelloSchema.parse(hello)).not.toHaveProperty('aiClis');
		expect(agentHelloSchema.parse({ ...hello, aiClis: {} }).aiClis).toEqual({ install: false });
		const older = agentHelloSchema.omit({ aiClis: true });
		expect(older.parse({ ...hello, aiClis: { install: true } })).toEqual(older.parse(hello));
	});

	it('[TC-PDHOST-121] an older peer refuses the new frame alone, which is why it is never sent one', () => {
		const olderAgent = without(agentDownstreamSchema, 'aiClis');
		expect(olderAgent.safeParse({ type: 'aiClis', aiClis: { syncId, items: [] } }).success).toBe(false);
		expect(olderAgent.safeParse({ type: 'credentials', credentials: { syncId, items: [] } }).success).toBe(true);
		const olderServer = without(agentUpstreamSchema, 'aiCliState');
		expect(olderServer.safeParse({ type: 'aiCliState', state: { syncId, items: [] } }).success).toBe(false);
		expect(olderServer.safeParse({ type: 'hello', hello: { ...hello, aiClis: { install: true } } }).success).toBe(true);
	});
});

describe('what the AI CLI frames carry', () => {
	it('[TC-PDHOST-117] a version is three numbers, and a command a name', () => {
		for (const version of ['0.0.1', '2.1.357', '999999.0.0']) expect([version, takes({ version })]).toEqual([version, true]);
		for (const version of ['latest', '1.2', '1.2.3.4', 'v1.2.3', '1.2.3-beta', '01.2.3', '1.2.3\n', ' 1.2.3', '1.2.3/..', '1000000.0.0', '١.٢.٣']) expect([version, takes({ version })]).toEqual([version, false]);
		for (const command of ['../sh', 'a b', 'a/b', '', 'A']) expect([command, takes({ command })]).toEqual([command, false]);
	});

	it('[TC-PDHOST-118] a digest is a whole one, and a file has a size', () => {
		expect(takes({ files: [{ ...file, digest: `sha512:${'0b'.repeat(64)}` }] })).toBe(true);
		for (const digest of [`sha256:${'0b'.repeat(64)}`, `sha512:${'0a'.repeat(32)}`, `sha1:${'0a'.repeat(20)}`, `sha256:${'0A'.repeat(32)}`, '']) expect([digest, takes({ files: [{ ...file, digest }] })]).toEqual([digest, false]);
		for (const size of [0, -1, 1.5, 4 * 1024 ** 3 + 1]) expect([size, takes({ files: [{ ...file, size }] })]).toEqual([size, false]);
	});

	it('[TC-PDHOST-121] holds the list, its files and an answer to their most', () => {
		const many = <T>(count: number, one: T): T[] => Array.from({ length: count }, () => one);
		expect(agentAiClisSchema.safeParse({ syncId, items: many(AI_CLIS_MAX, item) }).success).toBe(true);
		expect(agentAiClisSchema.safeParse({ syncId, items: many(AI_CLIS_MAX + 1, item) }).success).toBe(false);
		expect([takes({ files: many(AI_CLI_FILES_MAX, file) }), takes({ files: many(AI_CLI_FILES_MAX + 1, file) })]).toEqual([true, false]);
		const said = { programId: 'claude', revision, state: 'a-later-word', code: 'A_LATER_CODE' };
		expect(agentAiCliStateSchema.parse({ syncId, items: many(2 * AI_CLIS_MAX, said) }).items).toHaveLength(2 * AI_CLIS_MAX);
		expect(agentAiCliStateSchema.safeParse({ syncId, items: many(2 * AI_CLIS_MAX + 1, said) }).success).toBe(false);
	});
});
