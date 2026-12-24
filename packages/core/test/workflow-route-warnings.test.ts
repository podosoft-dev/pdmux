import { describe, expect, it } from 'vitest';
import { execRouteWarnings, parseWorkflow, WORKFLOW_SCHEMA, type ExecRouteWarning } from '../src/index.js';

const at = { x: 0, y: 0 };
type Line = [from: string, when: string, to: string];

const node = (id: string, type: string, config: Record<string, unknown> = {}, more: Record<string, unknown> = {}): Record<string, unknown> => ({ id, type, config, position: at, ...more });
const command = (id: string, outcomes: unknown[], more: Record<string, unknown> = {}): Record<string, unknown> =>
	// A command without outcomes has no list: an empty one is refused.
	node(id, 'host.exec', { hostId: '11111111-1111-4111-8111-111111111111', command: 'probe', ...(outcomes.length > 0 ? { outcomes } : {}) }, more);
const wait = (id: string): Record<string, unknown> => node(id, 'delay', { ms: 1_000 });
const lines = (list: Line[]): Record<string, unknown>[] => list.map(([from, when, to], index) => ({ id: `e${index}`, from, to, when }));
const start = node('start', 'trigger.manual');

function warned(nodes: Record<string, unknown>[], edges: Line[], more: Record<string, unknown> = {}): ExecRouteWarning[] {
	const parsed = parseWorkflow({ schema: WORKFLOW_SCHEMA, name: 'Routes', inputs: [], nodes, edges: lines(edges), ...more });
	if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
	return execRouteWarnings(parsed.definition);
}

/** One command after the trigger, with a line to a step of its own for each of `branches`. */
function flow(outcomes: unknown[], branches: string[]): ExecRouteWarning[] {
	const nodes = [start, command('check', outcomes), ...branches.map((_, index) => wait(`to${index}`))];
	return warned(nodes, [['start', 'success', 'check'], ...branches.map((branch, index): Line => ['check', branch, `to${index}`])]);
}

const gone = { name: 'gone', when: { exit: 0, match: '^GONE$' } };
const rest = { name: 'rest', when: { exit: 0 } };
const conflict = { name: 'conflict', when: { exit: 2 } };
const follows = (name: string, nodeId = 'check'): ExecRouteWarning => ({ nodeId, name, code: 'OUTCOME_FOLLOWS_SUCCESS' });
const othersEnd: ExecRouteWarning[] = [{ nodeId: 'check', code: 'OUTCOME_OTHERS_END' }];

describe('[TC-PDAUTO-877] with a success line, an outcome no line leaves is named', () => {
	it('names the outcome that would follow the success line', () => {
		expect(flow([gone], ['success'])).toEqual([follows('gone')]);
	});

	it('names each one exit 0 can take: a pattern alone, or a list of codes that holds 0', () => {
		const outcomes = [
			{ name: 'text', when: { match: '^T' } },
			{ name: 'list', when: { exit: [3, 0], match: '^L' } },
			{ name: 'kept', when: { match: '^K' } },
		];
		expect(flow(outcomes, ['success', 'kept'])).toEqual([follows('text'), follows('list')]);
	});
});

describe('[TC-PDAUTO-878] an outcome that never follows the success line is not named', () => {
	it('leaves out one of other exit codes: it goes to failure', () => {
		expect(flow([conflict, { name: 'codes', when: { exit: [3, 4], match: 'x' } }], ['success'])).toEqual([]);
	});

	it('leaves out one behind an outcome that takes every exit 0', () => {
		expect(flow([rest, gone], ['success', 'rest'])).toEqual([]);
		expect(flow([rest, gone], ['success'])).toEqual([follows('rest')]);
	});
});

describe('[TC-PDAUTO-879] without a success line, an answer on exit 0 that no outcome fits is told', () => {
	it('tells the step, once and with no outcome name', () => {
		expect(flow([gone], ['gone'])).toStrictEqual(othersEnd);
		expect(flow([gone], ['gone', 'failure'])).toStrictEqual(othersEnd);
	});

	it('tells it where the outcome that takes every exit 0 has no line', () => {
		expect(flow([gone, rest], ['gone'])).toStrictEqual(othersEnd);
	});
});

describe('[TC-PDAUTO-880] nothing is told where exit 0 cannot end quietly, or nothing was meant to follow', () => {
	it('is quiet where the outcome that takes every exit 0 has a line', () => {
		expect(flow([gone, rest], ['gone', 'rest'])).toEqual([]);
		expect(flow([{ name: 'rest', when: { exit: [0, 1] } }], ['rest'])).toEqual([]);
	});

	it('is quiet where the lines leave only outcomes of other exit codes: the exit code alone says success', () => {
		expect(flow([conflict, gone], ['conflict'])).toEqual([]);
	});

	it('is quiet where no outcome has a line, and for a command without outcomes', () => {
		expect(flow([gone], [])).toEqual([]);
		expect(flow([gone], ['failure'])).toEqual([]);
		expect(flow([], ['success'])).toEqual([]);
	});
});

describe('[TC-PDAUTO-881] lines a default or a repeat group gives count', () => {
	const nodes = [start, command('check', [gone]), wait('next'), wait('other')];
	const drawn: Line[] = [['start', 'success', 'check'], ['start', 'success', 'other']];

	it('counts a default line of an outcome as its line', () => {
		const defaults = { any: { gone: 'other' } };
		expect(warned(nodes, [...drawn, ['check', 'success', 'next']], { defaults })).toEqual([]);
		expect(warned([start, command('check', [gone]), wait('other')], drawn, { defaults })).toStrictEqual(othersEnd);
	});

	const pending = { name: 'pending', when: { match: '^PENDING' } };
	const grouped = (outcomes: unknown[], branch: string, more: Record<string, unknown> = {}): ExecRouteWarning[] =>
		warned([start, node('tries', 'repeat', { max: 3 }), command('check', outcomes, { group: 'tries' }), wait('after')],
			[['start', 'success', 'tries'], ['check', 'pending', 'tries'], ['tries', branch, 'after']], more);

	it('counts the success line of the group for a step inside it', () => {
		expect(grouped([pending, gone], 'success')).toEqual([follows('gone')]);
	});

	it('is quiet where the group has a done line, drawn or given by a default', () => {
		expect(grouped([pending], 'done')).toEqual([]);
		expect(grouped([pending], 'exhausted', { defaults: { kinds: { repeat: { done: 'after' } } } })).toEqual([]);
	});

	it('tells the step where the pass ends and nothing follows the group as done', () => {
		expect(grouped([pending], 'exhausted')).toStrictEqual(othersEnd);
	});
});

describe('[TC-PDAUTO-882] a command inside a block is judged for each call', () => {
	it('names the call and the inner step, by the lines that call draws', () => {
		const block = {
			id: 'probe',
			inputs: [],
			entry: 'check',
			nodes: [command('check', [gone]), wait('next')],
			edges: lines([['check', 'success', 'next']]),
			exits: [{ from: 'check', when: 'gone', result: 'gone' }, { from: 'next', when: 'success', result: 'done' }],
		};
		const call = (id: string): Record<string, unknown> => node(id, 'block.call', { block: 'probe', inputs: {} });
		const edges: Line[] = [['start', 'success', 'one'], ['start', 'success', 'two'], ['one', 'gone', 'after']];
		expect(warned([start, call('one'), call('two'), wait('after')], edges, { blocks: [block] })).toEqual([follows('gone', 'two__check')]);
	});
});
