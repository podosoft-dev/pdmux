/**
 * The AI CLIs a host has installed travel in `hello` and, when a later look finds
 * something new, in a heartbeat. A frame that fails validation takes its host off the
 * dashboard, so both keys stay optional and the program id stays an open string.
 */
import { describe, expect, it } from 'vitest';
import {
	AI_PROGRAM_MODELS_MAX,
	agentHelloSchema,
	aiProgramSchema,
	heartbeatSchema,
} from '../src/index.js';

const hello = {
	protocolVersion: 1,
	agentVersion: '0.1.42',
	hostname: 'h',
	os: 'linux',
	arch: 'amd64',
};

describe('[TC-PDAUTO-008] installed AI programs are an optional part of hello and heartbeat', () => {
	it('[TC-PDAUTO-008] leaves the key absent for an agent that has not looked', () => {
		expect(agentHelloSchema.parse(hello)).not.toHaveProperty('aiPrograms');
		expect(heartbeatSchema.parse({ ts: 1 })).not.toHaveProperty('aiPrograms');
	});

	it('[TC-PDAUTO-008] keeps "found none" apart from "did not look"', () => {
		const parsed = agentHelloSchema.parse({ ...hello, aiPrograms: { checkedAt: 1_784_000_000 } });
		expect(parsed.aiPrograms).toEqual({ checkedAt: 1_784_000_000, programs: [] });
	});

	it('[TC-PDAUTO-008] carries versions and a model list, and accepts a program this server has never heard of', () => {
		const parsed = heartbeatSchema.parse({
			ts: 1,
			aiPrograms: {
				checkedAt: 2,
				programs: [
					{ id: 'claude', version: '2.1.340' },
					{ id: 'opencode', version: '1.19.6', models: ['local/qwen3-27b'] },
					{ id: 'newcli' },
				],
			},
		});
		expect(parsed.aiPrograms?.programs).toEqual([
			{ id: 'claude', version: '2.1.340' },
			{ id: 'opencode', version: '1.19.6', models: ['local/qwen3-27b'] },
			{ id: 'newcli', version: null },
		]);
	});

	it('[TC-PDAGENT-605] keeps that a shell does not find a CLI, and adds nothing to a report without it', () => {
		const programs = [{ id: 'claude', version: '2.1.340', offPath: true }, { id: 'codex', version: '0.175.0' }];
		for (const parsed of [
			agentHelloSchema.parse({ ...hello, aiPrograms: { checkedAt: 2, programs } }),
			heartbeatSchema.parse({ ts: 1, aiPrograms: { checkedAt: 2, programs } }),
		]) {
			expect(parsed.aiPrograms?.programs).toStrictEqual(programs);
		}
		expect(aiProgramSchema.safeParse({ id: 'claude', offPath: 'yes' }).success).toBe(false);
	});

	it('[TC-PDAUTO-008] bounds the model list and every string so one host cannot bloat a frame', () => {
		const models = (count: number, length = 8) => Array.from({ length: count }, (_, i) => `${i}`.padEnd(length, 'm'));
		expect(aiProgramSchema.safeParse({ id: 'opencode', models: models(AI_PROGRAM_MODELS_MAX, 128) }).success).toBe(true);
		expect(aiProgramSchema.safeParse({ id: 'opencode', models: models(AI_PROGRAM_MODELS_MAX + 1) }).success).toBe(false);
		expect(aiProgramSchema.safeParse({ id: 'opencode', models: models(1, 129) }).success).toBe(false);
		expect(aiProgramSchema.safeParse({ id: '' }).success).toBe(false);
		expect(aiProgramSchema.safeParse({ id: 'claude', version: 'v'.repeat(65) }).success).toBe(false);
	});
});
