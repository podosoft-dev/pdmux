/** The example in docs/WORKFLOWS.md of several branches in one shared chain, and of one clean-up for every end but a success. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CLEANUP_ENDS, cleanupEnds, cleanupEntryOf, parseWorkflow, traceWorkflow, type WorkflowDefinition } from '../src/index.js';

function parsed(raw: unknown): WorkflowDefinition {
	const result = parseWorkflow(raw);
	if (!result.ok) throw new Error(JSON.stringify(result.issues));
	return result.definition;
}

describe('[TC-PDAUTO-647] the example of one shared chain and one clean-up in docs/WORKFLOWS.md', () => {
	const text = readFileSync(new URL('../../../docs/WORKFLOWS.md', import.meta.url), 'utf8');
	const block = /<!-- shared-chain-example -->\n```json\n([\s\S]*?)\n```/.exec(text)?.[1];
	const example = (): WorkflowDefinition => parsed(JSON.parse(block ?? '{}'));

	it('passes the save check, and brings its branches into one chain', () => {
		const definition = example();
		const into = definition.edges.filter((edge) => edge.to === 'check').map((edge) => edge.from);
		expect(into).toEqual(['write', 'fix']);
		for (const branch of ['docs', 'code']) {
			const result = traceWorkflow({ definition, given: [{ nodeId: 'kind', branch, output: { stdout: branch } }, { nodeId: branch === 'docs' ? 'write' : 'fix', branch: 'success', output: {} }] });
			expect([result.end.kind, result.visits.filter((visit) => visit.nodeId === 'check').length, result.cleanup]).toEqual(['succeeded', 1, 'none']);
		}
	});

	it('cleans up after every end but a success, and leaves the checkout of a person who took over alone', () => {
		const definition = example();
		const entry = cleanupEntryOf(definition);
		expect(cleanupEnds(entry?.config.when)).toEqual([...CLEANUP_ENDS]);
		const taken = traceWorkflow({ definition, given: [{ nodeId: 'kind', branch: 'code', output: { stdout: 'code' } }, { nodeId: 'fix', branch: 'waiting', output: {} }] });
		expect([taken.end.kind, taken.cleanup, taken.visits.filter((visit) => visit.cleanup).map((visit) => visit.nodeId)]).toEqual(['handed-over', 'ran', ['after', 'database', 'taken', 'tell']]);
		// The same clean-up after a failure, in the flow that leaves `failure` out of the defaults.
		const { failure, ...any } = definition.defaults?.any ?? {};
		expect(failure).toBe('person');
		const failing = { ...definition, defaults: { any } };
		const failed = traceWorkflow({ definition: failing, given: [{ nodeId: 'kind', branch: 'failure', output: {} }] });
		expect([failed.end.kind, failed.cleanup, failed.visits.filter((visit) => visit.cleanup).map((visit) => visit.nodeId)]).toEqual(['failed', 'ran', ['after', 'database', 'taken', 'discard']]);
	});
});
