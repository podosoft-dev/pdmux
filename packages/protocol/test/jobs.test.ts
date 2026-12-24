import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
	EXEC_OUTPUT_MAX,
	EXEC_STDIN_MAX,
	JOB_CHECK_MAX,
	JOB_STATES,
	JOB_TIMEOUT_MAX_MS,
	LOCAL_NOTE_TARGETS_MAX,
	agentCapabilitySchema,
	agentDownstreamSchema,
	agentExecSchema,
	agentHelloSchema,
	agentJobStartSchema,
	agentJobStateSchema,
	agentLocalRequestSchema,
	agentUpstreamSchema,
	execOutputSchema,
	localNoteTargetsResultSchema,
	localNoteTargetsSchema,
} from '../src/index.js';

const id = '7b2f9c10-4d3e-4a5b-9c6d-1e2f3a4b5c6d';
const hello = { protocolVersion: 1, agentVersion: '0.1.52', hostname: 'build-1', os: 'linux', arch: 'amd64' };

describe('[TC-PDAGENT-525] live output is asked for, and only from an agent that has it', () => {
	it('[TC-PDAGENT-525] an agent from before says it has neither live output nor jobs', () => {
		expect(agentHelloSchema.parse(hello).commands).toEqual({ execOutput: false, jobs: false });
		expect(agentHelloSchema.parse({ ...hello, commands: { execOutput: true } }).commands).toEqual({ execOutput: true, jobs: false });
	});

	it('[TC-PDAGENT-525] the two are no members of the closed enum, which an older server refuses the whole hello for', () => {
		for (const word of ['execOutput', 'jobs']) expect(agentCapabilitySchema.safeParse(word).success, word).toBe(false);
		expect(agentHelloSchema.safeParse({ ...hello, capabilities: ['exec', 'jobs'] }).success).toBe(false);
		// What an older server does with the object it does not know: it drops the key, and the hello stands.
		const older = agentHelloSchema.omit({ commands: true });
		expect(older.parse({ ...hello, commands: { execOutput: true, jobs: true } })).not.toHaveProperty('commands');
	});

	it('[TC-PDAGENT-525] an exec that does not ask is the exec of before', () => {
		expect(agentExecSchema.parse({ commandId: id, command: 'uptime' })).not.toHaveProperty('stream');
		expect(agentExecSchema.parse({ commandId: id, command: 'uptime', stream: true }).stream).toBe(true);
		const older = agentExecSchema.omit({ stream: true });
		expect(older.parse({ commandId: id, command: 'uptime', stream: true })).not.toHaveProperty('stream');
	});

	it('[TC-PDAGENT-525] holds each stream to the cap of a result and fills in what is left out', () => {
		expect(execOutputSchema.parse({ commandId: id, seq: 0 })).toEqual({ commandId: id, seq: 0, stdout: '', stderr: '', stdoutCut: false, stderrCut: false });
		expect(execOutputSchema.safeParse({ commandId: id, seq: 0, stdout: 'a'.repeat(EXEC_OUTPUT_MAX), stderr: 'b'.repeat(EXEC_OUTPUT_MAX) }).success).toBe(true);
		expect(execOutputSchema.safeParse({ commandId: id, seq: 0, stderr: 'b'.repeat(EXEC_OUTPUT_MAX + 1) }).success).toBe(false);
	});
});

describe('[TC-PDAGENT-528] a job is started, stopped and asked about by the id the server gave it', () => {
	it('[TC-PDAGENT-528] runs up to four hours and never without a limit', () => {
		expect(JOB_TIMEOUT_MAX_MS).toBe(4 * 60 * 60 * 1000);
		const job = { jobId: id, command: 'claude' };
		expect(agentJobStartSchema.parse({ ...job, timeoutMs: JOB_TIMEOUT_MAX_MS })).toEqual({ ...job, args: [], cwd: null, timeoutMs: JOB_TIMEOUT_MAX_MS });
		for (const timeoutMs of [undefined, 0, 999, JOB_TIMEOUT_MAX_MS + 1, 1500.5]) {
			expect(agentJobStartSchema.safeParse({ ...job, timeoutMs }).success, String(timeoutMs)).toBe(false);
		}
		expect(agentJobStartSchema.safeParse({ ...job, timeoutMs: 1000, stdin: 'a'.repeat(EXEC_STDIN_MAX + 1) }).success).toBe(false);
	});

	it('[TC-PDAGENT-528] an environment in the frame is dropped: the names are fixed, as for exec', () => {
		const parsed = agentJobStartSchema.parse({ jobId: id, command: 'env', timeoutMs: 1000, env: { LD_PRELOAD: '/tmp/x.so' } });
		expect(parsed).not.toHaveProperty('env');
	});

	it('[TC-PDAGENT-528] asks about 1 to 64 jobs', () => {
		const check = (count: number) => agentDownstreamSchema.safeParse({ type: 'jobCheck', jobIds: Array.from({ length: count }, () => id) }).success;
		expect([check(0), check(1), check(JOB_CHECK_MAX), check(JOB_CHECK_MAX + 1)]).toEqual([false, true, true, false]);
		expect(agentDownstreamSchema.parse({ type: 'jobStop', jobId: id })).toEqual({ type: 'jobStop', jobId: id });
	});

	it('[TC-PDAGENT-528] tells five states apart, and only an end it knows has an exit code', () => {
		expect([...JOB_STATES]).toEqual(['running', 'exited', 'stopped', 'lost', 'unknown']);
		for (const state of JOB_STATES) {
			const frame = agentUpstreamSchema.parse({ type: 'jobState', job: { jobId: id, state } });
			expect(frame.type === 'jobState' && frame.job).toEqual({
				jobId: id, state, exitCode: null, startedAt: null, endedAt: null, timedOut: false, stdout: '', stderr: '', truncated: false, code: null, message: '',
			});
		}
		expect(agentJobStateSchema.safeParse({ jobId: id, state: 'exited', exitCode: 0, stdout: 'a'.repeat(EXEC_OUTPUT_MAX + 1) }).success).toBe(false);
	});
});

describe('[TC-PDCOORD-118] a session asks which sessions it can leave a note for', () => {
	const session = { backend: 'tmux', tmuxId: '$3' } as const;
	const target = { name: 'plan', hostLabel: 'build-2', hostId: id, session };

	it('[TC-PDCOORD-118] asks by name and host label, both optional', () => {
		expect(Object.keys(localNoteTargetsSchema.shape).sort()).toEqual(['hostLabel', 'name']);
		const local = { requestId: id, op: 'noteTargets', session };
		expect(agentLocalRequestSchema.parse({ ...local, noteTargets: {} }).noteTargets).toEqual({});
		for (const bad of [{ name: '' }, { hostLabel: '' }, { name: 'a'.repeat(256) }]) {
			expect(agentLocalRequestSchema.safeParse({ ...local, noteTargets: bad }).success, JSON.stringify(bad)).toBe(false);
		}
	});

	it('[TC-PDCOORD-118] lists at most fifty and counts the rest', () => {
		expect(LOCAL_NOTE_TARGETS_MAX).toBe(50);
		const list = (count: number) => localNoteTargetsResultSchema.safeParse({ targets: Array.from({ length: count }, () => target), more: 4 });
		expect(list(50).success).toBe(true);
		expect(list(51).success).toBe(false);
		expect(localNoteTargetsResultSchema.parse({ targets: [target] })).toEqual({ targets: [{ ...target, self: false }], more: 0 });
	});

	it('[TC-PDCOORD-120] a server that does not know the question is not taken for "nobody"', () => {
		const result = { requestId: id, op: 'noteTargets' };
		const refused = agentDownstreamSchema.parse({ type: 'localResult', result: { ...result, code: 'LOCAL_OP_UNSUPPORTED' } });
		expect(refused.type === 'localResult' && refused.result).not.toHaveProperty('noteTargets');
		const nobody = agentDownstreamSchema.parse({ type: 'localResult', result: { ...result, code: 'ok', noteTargets: { targets: [] } } });
		expect(nobody.type === 'localResult' && nobody.result.noteTargets).toEqual({ targets: [], more: 0 });
		expect(localNoteTargetsResultSchema.safeParse({ more: 0 }).success).toBe(false);
		// What an older server makes of the question: the operation's name arrives, its payload does not.
		const older = z.object(agentLocalRequestSchema.shape).omit({ noteTargets: true, conversation: true });
		expect(older.parse({ ...result, session, noteTargets: {} })).toEqual({ ...result, session });
	});
});
