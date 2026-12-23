import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
	HOST_CREDENTIALS_MAX,
	HOST_CREDENTIAL_VALUE_MAX,
	agentCapabilitySchema,
	agentCredentialStateSchema,
	agentCredentialsSchema,
	agentDownstreamSchema,
	agentHelloSchema,
	agentUpstreamSchema,
} from '../src/index.js';

const syncId = '7b2f9c10-4d3e-4a5b-9c6d-1e2f3a4b5c6d';
const id = '3c1d2e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
const revision = '5d6e7f80-1a2b-4c3d-8e4f-5a6b7c8d9e0f';
const hello = { protocolVersion: 1, agentVersion: '0.1.60', hostname: 'build-1', os: 'linux', arch: 'amd64' };
const env = { id, revision, kind: 'env', name: 'EXAMPLE_TOKEN', value: 'v' };
const file = { id, revision, kind: 'file', path: '.config/example/token', replace: false, value: 'v' };

/** The contract as a peer from before a frame has it: every other frame, unchanged. */
function without(union: typeof agentUpstreamSchema | typeof agentDownstreamSchema, type: string) {
	const options = (union.options as z.ZodObject<{ type: z.ZodLiteral<string> }>[]).filter((one) => one.shape.type.value !== type);
	expect(options).toHaveLength(union.options.length - 1);
	return z.discriminatedUnion('type', options as never);
}

describe('[TC-PDHOST-106] the credential frames beside a peer from before them', () => {
	it('[TC-PDHOST-106] an agent that does not say so keeps none, and that stays absent', () => {
		expect(agentHelloSchema.parse(hello)).not.toHaveProperty('credentials');
		expect(agentHelloSchema.parse({ ...hello, credentials: {} }).credentials).toEqual({ env: false, file: false });
		expect(agentHelloSchema.parse({ ...hello, credentials: { env: true, later: true } }).credentials).toEqual({ env: true, file: false });
	});

	it('[TC-PDHOST-106] an older server takes the hello and drops what it does not know', () => {
		const older = agentHelloSchema.omit({ credentials: true });
		expect(older.parse({ ...hello, credentials: { env: true, file: true } })).toEqual(older.parse(hello));
		expect(agentCapabilitySchema.safeParse('credentials').success).toBe(false);
	});

	it('[TC-PDHOST-106] an older peer refuses the new frame alone, which is why it is never sent one', () => {
		const olderAgent = without(agentDownstreamSchema, 'credentials');
		expect(olderAgent.safeParse({ type: 'credentials', credentials: { syncId, items: [] } }).success).toBe(false);
		expect(olderAgent.safeParse({ type: 'ping', ts: 1 }).success).toBe(true);
		const olderServer = without(agentUpstreamSchema, 'credentialState');
		expect(olderServer.safeParse({ type: 'credentialState', state: { syncId, items: [] } }).success).toBe(false);
		expect(olderServer.safeParse({ type: 'hello', hello: { ...hello, credentials: { env: true, file: true } } }).success).toBe(true);
	});
});

describe('[TC-PDHOST-106] what the credential frames carry', () => {
	it('[TC-PDHOST-106] holds the list and each value to their most', () => {
		const items = (count: number, value: string) => ({ syncId, items: Array.from({ length: count }, () => ({ ...env, value })) });
		expect(agentCredentialsSchema.safeParse(items(HOST_CREDENTIALS_MAX, 'x'.repeat(HOST_CREDENTIAL_VALUE_MAX))).success).toBe(true);
		expect(agentCredentialsSchema.safeParse(items(HOST_CREDENTIALS_MAX + 1, 'x')).success).toBe(false);
		expect(agentCredentialsSchema.safeParse(items(1, 'x'.repeat(HOST_CREDENTIAL_VALUE_MAX + 1))).success).toBe(false);
		expect([HOST_CREDENTIALS_MAX, HOST_CREDENTIAL_VALUE_MAX]).toEqual([16, 16 * 1024]);
	});

	it('[TC-PDHOST-106] keeps one that cannot be read in the list, without a value', () => {
		const { value: _env, ...noEnv } = env;
		const { value: _file, ...noFile } = file;
		const items = [{ ...noEnv, unreadable: true }, { ...noFile, unreadable: true }];
		expect(agentCredentialsSchema.parse({ syncId, items }).items).toEqual(items);
	});

	it('[TC-PDHOST-106] leaves a name and a path to the agent, which answers for each', () => {
		const items = [{ ...env, name: 'PATH' }, { ...env, name: 'not a name' }, { ...file, path: '../outside' }, { ...file, path: '/etc/passwd' }];
		expect(agentCredentialsSchema.parse({ syncId, items }).items).toEqual(items);
	});

	it('[TC-PDHOST-106] says what the host holds, nothing of it, or that it cannot say', () => {
		const say = (held: unknown) => agentHelloSchema.safeParse({ ...hello, credentials: { env: true, file: true, held } });
		const one = { id, revision };
		expect(say([one]).data?.credentials?.held).toEqual([one]);
		expect(say([]).data?.credentials?.held).toEqual([]);
		expect(agentHelloSchema.parse({ ...hello, credentials: { file: true } }).credentials).not.toHaveProperty('held');
		expect(say(null).success).toBe(false);
		expect(say(Array(2 * HOST_CREDENTIALS_MAX).fill(one)).success).toBe(true);
		expect(say(Array(2 * HOST_CREDENTIALS_MAX + 1).fill(one)).success).toBe(false);
		// Nothing but which value it is.
		expect(say([{ ...one, value: 'v' }]).data?.credentials?.held).toEqual([one]);
	});

	it('[TC-PDHOST-106] takes a file by its name, and one with neither name nor path beside the others', () => {
		const { path: _path, ...bare } = file;
		const items = [{ ...bare, name: 'example-token' }, bare, { ...bare, name: '../not-plain' }, { ...file, name: 'both' }, env];
		expect(agentCredentialsSchema.parse({ syncId, items }).items).toEqual(items);
	});

	it('[TC-PDHOST-106] answers with open words, for the host\'s own and for as many taken away', () => {
		const item = { id, revision, state: 'a-later-word', code: 'A_LATER_CODE' };
		const answer = { syncId, items: Array.from({ length: 2 * HOST_CREDENTIALS_MAX }, () => item) };
		expect(agentCredentialStateSchema.parse(answer)).toEqual(answer);
		expect(agentCredentialStateSchema.safeParse({ syncId, items: [...answer.items, item] }).success).toBe(false);
		// A value that got in there by mistake goes no further than the reader.
		expect(agentCredentialStateSchema.parse({ syncId, items: [{ ...item, value: 'v' }] }).items).toEqual([item]);
	});
});
