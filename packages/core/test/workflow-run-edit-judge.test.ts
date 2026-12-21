import { describe, expect, it } from 'vitest';

import { applyRunEdit, parseWorkflow, WORKFLOW_SCHEMA, type RunEditResult, type WorkflowDefinition } from '../src/index';

/** A judge of a run under way that changes over between answers written by hand and the hosts of a look: its lines follow, or the edit is refused. */
type Raw = Record<string, unknown>;
type Line = [from: string, to: string, when: string, extra?: { main: true }];

const HOST = '11111111-1111-4111-8111-111111111111';
const CHOICES = [{ id: 'yes', description: 'Ready' }, { id: 'no', description: 'Not yet' }, { id: 'late', description: 'Too late' }];
const ANSWERS: Raw = { hostId: HOST, prompt: 'Ready?', choices: CHOICES };
const HOSTS: Raw = { hostId: HOST, prompt: 'Which host?', choicesFrom: 'look' };
const none = new Set<string>();

const command = (id: string, extra: Raw = {}): Raw => ({ id, type: 'host.exec', config: { hostId: HOST, command: id }, ...extra });
const BEFORE: Line[] = [['start', 'look', 'success'], ['look', 'judge', 'unclear'], ['look', 'pick', 'clear']];

function flow(judge: Raw, lines: Line[], nodes: Raw[] = [], first: Line[] = BEFORE, group?: string): WorkflowDefinition {
	const parsed = parseWorkflow({
		schema: WORKFLOW_SCHEMA, name: 'Choose', inputs: [],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {} }, { id: 'look', type: 'session.look', config: { pick: 'pick' } }, { id: 'judge', type: 'agent.judge', config: judge, ...(group ? { group } : {}) },
			{ id: 'pick', type: 'session.pick', config: { want: 'shell' } }, command('other'), ...nodes,
		].map((node, index) => ({ position: { x: 0, y: index * 100 }, ...node })),
		edges: [...first, ['pick', 'other', 'failure'] as Line, ...lines].map(([from, to, when, extra]) => ({ id: `${from}-${to}-${when}`, from, to, when, ...extra })),
	});
	if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
	return parsed.definition;
}
const turn = (definition: WorkflowDefinition, config: Raw, started: ReadonlySet<string> = none): RunEditResult => applyRunEdit(definition, { action: 'update', nodeId: 'judge', node: { config } }, started);
const leaving = (result: RunEditResult): unknown[] => {
	if (!result.ok) throw new Error(`${result.message} ${JSON.stringify(result.issues)}`);
	return result.definition.edges.filter((edge) => edge.from === 'judge').map((edge) => [edge.to, edge.when, ...(edge.main ? ['main'] : [])]);
};
const refused = (result: RunEditResult): { code: string; message: string; edges: unknown[] } => {
	if (result.ok) throw new Error(`not refused: ${JSON.stringify(result.definition.edges)}`);
	return { code: result.code, message: result.message, edges: (result.issues ?? []).map((issue) => [issue.code, issue.edgeId]) };
};

describe('[TC-PDAUTO-644] a judge of a run that is asked about the hosts of a look instead of its answers', () => {
	it('[TC-PDAUTO-644] goes on by its only branch where its answers went, and one that failed as before', () => {
		const definition = flow(ANSWERS, [['judge', 'pick', 'yes'], ['judge', 'pick', 'no', { main: true }], ['judge', 'pick', 'late'], ['judge', 'pick', 'failure']]);
		const result = turn(definition, HOSTS);
		expect(leaving(result)).toEqual([['pick', 'decided', 'main'], ['pick', 'failure']]);
		// Nothing else of the run moved.
		expect(result.ok && result.definition.edges.filter((edge) => edge.from !== 'judge')).toEqual(definition.edges.filter((edge) => edge.from !== 'judge'));
		expect(result.ok && result.fields).toEqual(['config.choices', 'config.choicesFrom', 'config.prompt']);
	});

	it('[TC-PDAUTO-644] takes every line of the way it goes on: the main one, else that of its first answer with a line', () => {
		const two: Line[] = [['judge', 'pick', 'no'], ['judge', 'other', 'no']];
		expect(leaving(turn(flow(ANSWERS, two), HOSTS))).toEqual([['pick', 'decided'], ['other', 'decided']]);
		expect(leaving(turn(flow(ANSWERS, [['judge', 'other', 'late'], ...two]), HOSTS))).toEqual([['pick', 'decided'], ['other', 'decided']]);
		// With a main line, the first answer's is the one that is left.
		const marked = refused(turn(flow(ANSWERS, [['judge', 'pick', 'yes'], ['judge', 'other', 'no', { main: true }]]), HOSTS));
		expect(marked.edges).toEqual([['EDGE_BAD_CONDITION', 'judge-pick-yes']]);
	});

	it('[TC-PDAUTO-644] an answer called like the only branch is the way on', () => {
		const choices = [{ id: 'no', description: 'No' }, { id: 'decided', description: 'Yes' }];
		const definition = flow({ ...ANSWERS, choices }, [['judge', 'pick', 'no'], ['judge', 'pick', 'decided']]);
		expect(leaving(turn(definition, HOSTS))).toEqual([['pick', 'decided']]);
	});

	it('[TC-PDAUTO-644] is refused where another answer led to another step, with the line by its id, its steps and its branch', () => {
		const definition = flow(ANSWERS, [['judge', 'pick', 'yes'], ['judge', 'other', 'no'], ['judge', 'other', 'late']]);
		const answer = refused(turn(definition, HOSTS));
		expect(answer).toMatchObject({ code: 'WORKFLOW_INVALID', edges: [['EDGE_BAD_CONDITION', 'judge-other-no'], ['EDGE_BAD_CONDITION', 'judge-other-late']] });
		expect(answer.message).toContain('judge-other-no (judge to other on no), judge-other-late (judge to other on late)');
		expect(answer.message).not.toContain('judge-pick');
	});

	it('[TC-PDAUTO-644] a refusal names five lines and counts the rest', () => {
		const more = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => command(id));
		const definition = flow(ANSWERS, [['judge', 'pick', 'yes'], ...more.map((node): Line => ['judge', node.id as string, 'no'])], more);
		const { message } = refused(turn(definition, HOSTS));
		expect(message).toContain('judge-e-no');
		expect(message).not.toContain('judge-f-no');
		expect(message).toContain(' and 2 more');
	});
});

describe('[TC-PDAUTO-644] a judge of a run that is asked for answers instead of a host', () => {
	it('[TC-PDAUTO-644] goes on for every answer where the chosen host went, each on a line of its own', () => {
		const definition = flow(HOSTS, [['judge', 'pick', 'decided', { main: true }], ['judge', 'pick', 'failure']]);
		const result = turn(definition, ANSWERS);
		expect(leaving(result)).toEqual([['pick', 'yes', 'main'], ['pick', 'no'], ['pick', 'late'], ['pick', 'failure']]);
		const ids = result.ok ? result.definition.edges.map((edge) => edge.id) : [];
		expect(new Set(ids).size).toBe(ids.length);
		expect(ids).toContain('judge-pick-decided');
	});

	it('[TC-PDAUTO-644] changed over and back it ends where it began, with one line', () => {
		const there = turn(flow(HOSTS, [['judge', 'pick', 'decided', { main: true }]]), ANSWERS);
		if (!there.ok) throw new Error(there.message);
		expect(leaving(turn(there.definition, HOSTS))).toEqual([['pick', 'decided', 'main']]);
	});

	it('[TC-PDAUTO-644] a line that goes by its success or its failure hangs on neither kind and stays', () => {
		const definition = flow(HOSTS, [['judge', 'pick', 'success'], ['judge', 'other', 'failure']]);
		const there = turn(definition, ANSWERS);
		expect(there.ok && there.definition.edges).toEqual(definition.edges);
	});
});

describe('[TC-PDAUTO-644] what already ran', () => {
	const LOOP = [{ id: 'again', type: 'repeat', config: { max: 3 } }, command('last')];
	const around: Line[] = [['start', 'look', 'success'], ['look', 'again', 'unclear'], ['look', 'pick', 'clear']];

	it('[TC-PDAUTO-644] a line into a step that started is not rewritten: the edit is refused and names it', () => {
		// The judge inside a repeat group asks for another pass: that line leads into the group, which runs.
		const answers = flow(ANSWERS, [['judge', 'again', 'no'], ['again', 'last', 'done']], LOOP, around, 'again');
		expect(leaving(turn(answers, HOSTS))).toEqual([['again', 'decided']]);
		const started = new Set(['start', 'look', 'again']);
		expect(refused(turn(answers, HOSTS, started))).toMatchObject({ code: 'WORKFLOW_INVALID', edges: [['EDGE_BAD_CONDITION', 'judge-again-no']], message: expect.stringContaining('judge-again-no (judge to again on no)') });
		const hosts = flow(HOSTS, [['judge', 'again', 'decided'], ['again', 'last', 'done']], LOOP, around, 'again');
		expect(refused(turn(hosts, ANSWERS, started)).message).toContain('judge-again-decided (judge to again on decided)');
	});

	it('[TC-PDAUTO-644] a line out of its group that goes by one of its answers is left, and named', () => {
		const definition = flow(ANSWERS, [['judge', 'again', 'no'], ['again', 'last', 'yes']], LOOP, around, 'again');
		expect(refused(turn(definition, HOSTS)).message).toContain('again-last-yes (again to last on yes)');
	});

	it('[TC-PDAUTO-644] a judge that started does not change at all', () => {
		const definition = flow(ANSWERS, [['judge', 'pick', 'yes']]);
		expect(refused(turn(definition, HOSTS, new Set(['start', 'look', 'judge']))).code).toBe('NODE_STARTED');
	});
});

describe('[TC-PDAUTO-644] an edit that changes over nothing', () => {
	it('[TC-PDAUTO-644] leaves the lines, and an answer taken out under its line is refused as it was', () => {
		const definition = flow(ANSWERS, [['judge', 'pick', 'yes'], ['judge', 'other', 'no']]);
		const asked = turn(definition, { ...ANSWERS, prompt: 'Ready now?' });
		expect(asked.ok && asked.definition.edges).toEqual(definition.edges);
		const without = refused(turn(definition, { ...ANSWERS, choices: [CHOICES[0]!, CHOICES[2]!] }));
		expect([without.message, without.edges]).toEqual(['The run would have problems; see details', [['EDGE_BAD_CONDITION', 'judge-other-no']]]);
	});

	it('[TC-PDAUTO-644] settings that are wrong in themselves are refused as before', () => {
		const definition = flow(ANSWERS, [['judge', 'pick', 'yes']]);
		const answer = refused(turn(definition, { ...HOSTS, choicesFrom: 'nothing' }));
		expect([answer.code, answer.message]).toEqual(['WORKFLOW_INVALID', 'The run would have problems; see details']);
	});
});
