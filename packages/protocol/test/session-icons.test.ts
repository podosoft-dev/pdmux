import { describe, expect, it } from 'vitest';
import { agentHelloSchema, muxSessionSchema } from '../src/index.js';

describe('Display hints from an agent', () => {
	it('[TC-PDHOST-130] accepts a Linux ID, leaves it absent on older hosts and rejects paths', () => {
		const host = { protocolVersion: 1, agentVersion: '1', hostname: 'test', os: 'linux', arch: 'amd64' };
		expect(agentHelloSchema.parse(host)).not.toHaveProperty('distributionId');
		expect(agentHelloSchema.parse({ ...host, distributionId: 'opensuse-leap' }).distributionId).toBe('opensuse-leap');
		for (const distributionId of ['', '/bin/sh', 'NAME=Fedora', 'a'.repeat(65)]) {
			expect(agentHelloSchema.safeParse({ ...host, distributionId }).success).toBe(false);
		}
	});

	it('[TC-PDHOST-131] keeps the shell and program separate from the activity judgment', () => {
		const native = { name: 'dev', backend: 'native', shell: 'zsh', foregroundProgram: 'nvim' };
		expect(muxSessionSchema.parse(native)).toMatchObject(native);
		expect(muxSessionSchema.parse(native)).not.toHaveProperty('activity');
		expect(muxSessionSchema.parse({ name: 'dev' })).not.toHaveProperty('shell');
		for (const key of ['shell', 'foregroundProgram']) {
			expect(muxSessionSchema.safeParse({ ...native, [key]: 'x'.repeat(65) }).success).toBe(false);
		}
	});
});
