/** After which ends of a run its clean-up runs, and what its steps read of a hand-over. */
import { describe, expect, it } from 'vitest';
import {
	CLEANUP_ENDS,
	cleanupEnds,
	cleanupEntryOutput,
	cleanupRunsAfter,
	cleanupWhenOf,
	cleansUpAfterHandover,
	parseWorkflow,
	traceWorkflow,
	WORKFLOW_SCHEMA,
	type CleanupEnd,
	type TraceGiven,
	type WorkflowDefinition,
	type WorkflowIssue,
} from '../src/index.js';

const at = { x: 0, y: 0 };
const HOST = '22222222-2222-4222-8222-222222222222';

function flow(when?: unknown): Record<string, unknown> {
	return {
		schema: WORKFLOW_SCHEMA,
		name: 'Build',
		inputs: [],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'build', type: 'host.exec', config: { hostId: HOST, command: 'make' }, position: at },
			{ id: 'later', type: 'host.exec', config: { hostId: HOST, command: 'make', args: ['check'] }, position: at },
			{ id: 'person', type: 'handoff', config: { message: 'Look at {{ nodes.build.output.stdout }}' }, position: at },
			{ id: 'clean', type: 'cleanup.start', config: when === undefined ? {} : { when }, position: at },
			{ id: 'said', type: 'notify', config: { title: '{{ end.status }} at {{ end.nodeId }} [{{ end.code }}]', message: '{{ end.message }} / {{ nodes.later.output.stdout }}' }, position: at },
		],
		edges: [
			{ id: 'e1', from: 'start', to: 'build', when: 'success' },
			{ id: 'e2', from: 'build', to: 'person', when: 'failure' },
			{ id: 'e3', from: 'build', to: 'later', when: 'success' },
			{ id: 'c1', from: 'clean', to: 'said', when: 'success' },
		],
	};
}

function parsed(raw: unknown): WorkflowDefinition {
	const result = parseWorkflow(raw);
	if (!result.ok) throw new Error(JSON.stringify(result.issues));
	return result.definition;
}

function issuesOf(raw: unknown): WorkflowIssue[] {
	const result = parseWorkflow(raw);
	return result.ok ? [] : result.issues;
}

describe('[TC-PDAUTO-645] the ends a clean-up runs after', () => {
	it('are the words of before with the meaning of before, and a hand-over only where it is named', () => {
		const after = (when: unknown): string[] => ['failed', 'cancelled', 'handed-over', 'succeeded'].filter((status) => cleanupRunsAfter({ config: when === undefined ? {} : { when } }, status));
		expect([after(undefined), after('both'), after('failed'), after('cancelled')]).toEqual([['failed', 'cancelled'], ['failed', 'cancelled'], ['failed'], ['cancelled']]);
		expect([after('handed-over'), after(['handed-over', 'failed']), after([...CLEANUP_ENDS])]).toEqual([['handed-over'], ['failed', 'handed-over'], ['failed', 'cancelled', 'handed-over']]);
		// Stored by a version that knows more than this one: nothing runs on a guess.
		expect([after('succeeded'), after(['both']), after([]), after(7)]).toEqual([[], [], [], []]);
		expect([cleansUpAfterHandover(parsed(flow())), cleansUpAfterHandover(parsed(flow('handed-over'))), cleansUpAfterHandover({ nodes: [] })]).toEqual([false, true, false]);
	});

	it('are written in the words older versions read wherever those say it, and read back as the same ends', () => {
		const some: CleanupEnd[][] = [['failed'], ['cancelled'], ['failed', 'cancelled'], ['handed-over'], ['failed', 'handed-over'], ['cancelled', 'handed-over'], ['failed', 'cancelled', 'handed-over']];
		expect(some.map(cleanupWhenOf)).toEqual(['failed', 'cancelled', 'both', 'handed-over', ['failed', 'handed-over'], ['cancelled', 'handed-over'], ['failed', 'cancelled', 'handed-over']]);
		for (const ends of some) {
			expect(cleanupEnds(cleanupWhenOf(ends))).toEqual(ends);
			expect(issuesOf(flow(cleanupWhenOf(ends)))).toEqual([]);
		}
	});

	it('are refused when they are not ends of a run, named twice, or none', () => {
		for (const when of ['succeeded', 'handoff', '', [], ['both'], ['failed', 'failed'], ['failed', 'succeeded'], ['failed', 1], { failed: true }, null, true]) {
			expect(issuesOf(flow(when)).map((issue) => [issue.code, issue.path])).toEqual([['FIELD_INVALID', 'nodes[4].config.when']]);
		}
		expect(issuesOf(flow('handoff'))[0]?.message).toBe('when is one of failed, cancelled, handed-over, both (failed and cancelled), or a list of the first 3, each once');
	});
});

describe('[TC-PDAUTO-646] what a clean-up reads of the end', () => {
	it('is the whole text of a hand-over, and a failure\'s message as a run keeps it', () => {
		const long = `${'a'.repeat(600)}🚀`;
		expect(cleanupEntryOutput({ status: 'handed-over', code: null, message: long, nodeId: 'person' })).toEqual({ status: 'handed-over', code: null, message: long, nodeId: 'person' });
		expect(Array.from(String(cleanupEntryOutput({ status: 'failed', code: 'X', message: long, nodeId: 'build' }).message))).toHaveLength(512);
		expect(cleanupEntryOutput({ status: 'handed-over', code: null, message: '', nodeId: 'person' }).message).toBeNull();
	});

	const given: TraceGiven[] = [{ nodeId: 'build', branch: 'failure', output: { stdout: 'fix/7' } }];
	it('a trace fills in after a hand-over as a run does, and says which step did not run', () => {
		const result = traceWorkflow({ definition: parsed(flow([...CLEANUP_ENDS])), given });
		expect([result.end.kind, result.end.nodeId, result.cleanup, result.visits.map((visit) => visit.nodeId)]).toEqual(['handed-over', 'person', 'ran', ['start', 'build', 'person', 'clean', 'said']]);
		const said = result.visits.at(-1);
		expect(said?.inputs.find((input) => input.field === 'title')?.value).toBe('handed-over at person []');
		// `later` never ran: a notice says — for it, in a trace as in a run.
		expect(said?.inputs.find((input) => input.field === 'message')?.value).toBe('Look at fix/7 / —');
	});

	it('a trace runs no clean-up after a hand-over that `when` does not name', () => {
		for (const when of [undefined, 'both', 'failed', ['failed', 'cancelled']]) {
			const result = traceWorkflow({ definition: parsed(flow(when)), given });
			expect([result.end.kind, result.cleanup, result.visits.some((visit) => visit.cleanup)]).toEqual(['handed-over', 'none', false]);
		}
	});
});
