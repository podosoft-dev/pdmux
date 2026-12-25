import { describe, expect, it } from 'vitest';
import { boxesOf, layoutPositions, NODE_HEIGHT, NODE_WIDTH, parseWorkflow, WORKFLOW_SCHEMA, type WorkflowDefinition, type WorkflowNode } from '../src/index.js';

/*
 * A definition saved without positions over one that has some: what was there stays, and what is new
 * stands clear of everything. Judged on definitions of the size people keep in git, by measuring
 * every pair of boxes, never by one picture.
 */

type RawNode = { id: string; type: string; config: Record<string, unknown>; group?: string };
type RawEdge = { id: string; from: string; to: string; when: string };
interface Raw {
	nodes: RawNode[];
	edges: RawEdge[];
}

const note = (id: string, group?: string): RawNode => ({ id, type: 'notify', config: { title: id }, ...(group ? { group } : {}) });
const line = (from: string, to: string, when = 'success'): RawEdge => ({ id: `${from}-${when}-${to}`, from, to, when });

/** 32 cards: a main path with two repeat groups on it, side branches, one card many failures end in, and a clean-up. */
function base(): Raw {
	const nodes: RawNode[] = [
		{ id: 'start', type: 'trigger.manual', config: {} },
		...['find', 'read', 'claim', 'plan'].map((id) => note(id)),
		{ id: 'review', type: 'repeat', config: { max: 3 } },
		...['ask', 'answer', 'fix'].map((id) => note(id, 'review')),
		...['build', 'unit', 'lint', 'types'].map((id) => note(id)),
		{ id: 'tries', type: 'repeat', config: { max: 5 } },
		...['run', 'look', 'repair', 'again'].map((id) => note(id, 'tries')),
		...['commit', 'push', 'open', 'tell', 'close'].map((id) => note(id)),
		...['quiet', 'retry', 'warn', 'late'].map((id) => note(id)),
		{ id: 'blocked', type: 'handoff', config: { message: 'Look at it' } },
		{ id: 'clean', type: 'cleanup.start', config: {} },
		...['drop', 'undo', 'report'].map((id) => note(id)),
	];
	const chain = (...ids: string[]): RawEdge[] => ids.slice(1).map((id, index) => line(ids[index]!, id));
	const edges = [
		...chain('start', 'find', 'read', 'claim', 'plan', 'review'),
		...chain('ask', 'answer', 'fix', 'review'),
		line('review', 'build', 'done'),
		line('review', 'blocked', 'exhausted'),
		...chain('build', 'unit', 'lint', 'types', 'tries'),
		...chain('run', 'look', 'repair', 'again', 'tries'),
		line('tries', 'commit', 'done'),
		line('tries', 'blocked', 'exhausted'),
		...chain('commit', 'push', 'open', 'tell', 'close'),
		line('find', 'quiet', 'failure'),
		line('read', 'retry', 'failure'),
		line('retry', 'claim'),
		line('push', 'warn', 'failure'),
		line('warn', 'late'),
		...['claim', 'plan', 'build', 'unit', 'lint', 'types', 'commit'].map((id) => line(id, 'blocked', 'failure')),
		...chain('clean', 'drop', 'undo', 'report'),
	];
	return { nodes, edges };
}

const parse = (raw: Raw, placed?: readonly WorkflowNode[]): WorkflowDefinition => {
	const result = parseWorkflow({ schema: WORKFLOW_SCHEMA, name: 'Issue', inputs: [], nodes: raw.nodes, edges: raw.edges }, placed ? { placed } : {});
	if (!result.ok) throw new Error(JSON.stringify(result.issues));
	return result.definition;
};
const at = (definition: WorkflowDefinition, id: string): { x: number; y: number } => definition.nodes.find((node) => node.id === id)!.position;

/** Every pair of boxes that share a point, frames included, a frame and its own steps left out. */
function touching(definition: WorkflowDefinition): string[] {
	const boxes = boxesOf(definition);
	const out: string[] = [];
	definition.nodes.forEach((a, index) => {
		for (const b of definition.nodes.slice(index + 1)) {
			if (a.group === b.id || b.group === a.id) continue;
			const [p, q] = [boxes.get(a.id)!, boxes.get(b.id)!];
			if (Math.max(p.x, q.x) <= Math.min(p.x + p.width, q.x + q.width) && Math.max(p.y, q.y) <= Math.min(p.y + p.height, q.y + q.height)) out.push(`${a.id}/${b.id}`);
		}
	});
	return out;
}

/** Gap between the boxes of two nodes, the longer of across and down. */
function gapTo(definition: WorkflowDefinition, from: string, to: string): number {
	const boxes = boxesOf(definition);
	const [a, b] = [boxes.get(from)!, boxes.get(to)!];
	return Math.max(b.x - a.x - a.width, a.x - b.x - b.width, b.y - a.y - a.height, a.y - b.y - b.height);
}

function random(seed: number): () => number {
	let state = seed * 2_654_435_761 + 1;
	return () => {
		state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
		return state / 2_147_483_648;
	};
}

const moveTo = (definition: WorkflowDefinition, place: (node: WorkflowNode) => { x: number; y: number }): WorkflowDefinition => ({ ...definition, nodes: definition.nodes.map((node) => ({ ...node, position: place(node) })) });

/** How a person may have left the cards. No two cards touch in any of them. */
const ARRANGED: Record<string, (placed: WorkflowDefinition) => WorkflowDefinition> = {
	'as the server placed them': (placed) => placed,
	'closer together': (placed) => moveTo(placed, (node) => ({ x: Math.round(node.position.x * 0.86), y: Math.round(node.position.y * 0.72) })),
	'from left to right': (placed) => moveTo(placed, (node) => ({ x: Math.round(node.position.y * 2.2), y: Math.round(node.position.x * 1.1) })),
	'moved about by hand': (placed) => {
		const next = random(7);
		return moveTo(placed, (node) => ({ x: Math.round(node.position.x * 1.7 + next() * 60), y: Math.round(node.position.y * 1.25 + next() * 24) }));
	},
};
const arranged = (raw: Raw): Array<[string, WorkflowDefinition]> =>
	Object.entries(ARRANGED).map(([name, how]) => {
		const definition = how(parse(raw));
		expect(touching(definition), name).toEqual([]);
		return [name, definition];
	});

/** What a person changes in the file. Each gives a definition the parser takes. */
const edit = {
	/** A step between `id` and what follows it on success, in the same group. */
	after(raw: Raw, id: string, name: string): Raw {
		const group = raw.nodes.find((node) => node.id === id)!.group;
		return {
			nodes: [...raw.nodes, note(name, group)],
			edges: [...raw.edges.map((edge) => (edge.from === id && edge.when === 'success' ? line(name, edge.to) : edge)), line(id, name)],
		};
	},
	/** A branch off `id` that ends there. */
	aside(raw: Raw, id: string, name: string): Raw {
		const group = raw.nodes.find((node) => node.id === id)!.group;
		return { nodes: [...raw.nodes, note(name, group)], edges: [...raw.edges, line(id, name, 'failure')] };
	},
	/** `id` taken out of its path, the path closed behind it. */
	without(raw: Raw, id: string): Raw {
		const next = raw.edges.find((edge) => edge.from === id && edge.when === 'success');
		return {
			nodes: raw.nodes.filter((node) => node.id !== id),
			edges: raw.edges.filter((edge) => edge.from !== id).flatMap((edge) => (edge.to !== id ? [edge] : next ? [line(edge.from, next.to, edge.when)] : [])),
		};
	},
	/** `id` taken out of its path and put behind `step`, in the group that one is in, or in none. */
	move(raw: Raw, id: string, step: string): Raw {
		const out = edit.after(edit.without(raw, id), step, id);
		return out;
	},
	/** A repeat group of `size` new steps on the path after `id`. */
	group(raw: Raw, id: string, name: string, size: number): Raw {
		const inside = Array.from({ length: size }, (_, index) => note(`${name}${index}`, name));
		const next = raw.edges.find((edge) => edge.from === id && edge.when === 'success');
		return {
			nodes: [...raw.nodes, { id: name, type: 'repeat', config: { max: 2 } }, ...inside],
			edges: [
				...raw.edges.filter((edge) => edge !== next),
				line(id, name),
				...(next ? [line(name, next.to, 'done')] : []),
				...inside.slice(1).map((step, index) => line(inside[index]!.id, step.id)),
				line(inside[size - 1]!.id, name),
			],
		};
	},
	/** The steps `first` and `last`, next to each other on the path, put into a new group. */
	wrap(raw: Raw, first: string, last: string, name: string): Raw {
		const inside = new Set([first, last]);
		return {
			nodes: [...raw.nodes.map((node) => (inside.has(node.id) ? { ...node, group: name } : node)), { id: name, type: 'repeat', config: { max: 2 } }],
			edges: raw.edges.flatMap((edge) => {
				if (inside.has(edge.from) && inside.has(edge.to)) return [edge];
				if (edge.to === first) return [line(edge.from, name, edge.when)];
				if (edge.from === last && edge.when === 'success') return [line(name, edge.to, 'done')];
				return inside.has(edge.from) ? [] : [edge];
			}),
		};
	},
	/** The group `name` gone, its steps left on the path. */
	unwrap(raw: Raw, name: string): Raw {
		const steps = raw.nodes.filter((node) => node.group === name).map((node) => node.id);
		const [first, last] = [steps[0]!, steps[steps.length - 1]!];
		return {
			nodes: raw.nodes.filter((node) => node.id !== name).map(({ group, ...node }) => (group === undefined || group === name ? node : { ...node, group })),
			edges: raw.edges.flatMap((edge) => {
				if (edge.to === name) return steps.includes(edge.from) ? [] : [line(edge.from, first, edge.when)];
				if (edge.from !== name) return [edge];
				return edge.when === 'done' ? [line(last, edge.to)] : [];
			}),
		};
	},
};

/** The changes one at a time: the file after it, and the cards that may have to leave their place for it. */
const CHANGES: Record<string, { change: (raw: Raw) => Raw; mayMove?: string[] }> = {
	'a step in the middle of the main path': { change: (raw) => edit.after(raw, 'unit', 'new1') },
	'three steps in a row in the middle': { change: (raw) => edit.after(edit.after(edit.after(raw, 'plan', 'new1'), 'new1', 'new2'), 'new2', 'new3') },
	'a step right before a group and one right after': { change: (raw) => edit.after(edit.without(edit.after(raw, 'types', 'new1'), 'commit'), 'push', 'new2') },
	'steps at the end': { change: (raw) => edit.after(edit.after(raw, 'close', 'new1'), 'new1', 'new2') },
	'a branch off the middle': { change: (raw) => edit.aside(edit.aside(raw, 'open', 'new1'), 'tell', 'new2') },
	'a step at the end of a group': { change: (raw) => edit.after(raw, 'fix', 'new1') },
	'a step in the middle of a group': { change: (raw) => edit.after(raw, 'ask', 'new1') },
	'two steps and a branch in a group': { change: (raw) => edit.aside(edit.after(edit.after(raw, 'run', 'new1'), 'repair', 'new2'), 'look', 'new3') },
	'a step in each group': { change: (raw) => edit.after(edit.after(raw, 'fix', 'new1'), 'again', 'new2') },
	'a new group in the middle': { change: (raw) => edit.group(raw, 'build', 'newg', 3) },
	'a new group at the end': { change: (raw) => edit.group(raw, 'close', 'newg', 4) },
	'a step moved from the path into a group': { change: (raw) => edit.move(raw, 'lint', 'answer'), mayMove: ['lint'] },
	'a step moved from one group to the other': { change: (raw) => edit.move(raw, 'answer', 'look'), mayMove: ['answer'] },
	'a step moved out of a group': { change: (raw) => edit.move(raw, 'look', 'open'), mayMove: ['look'] },
	'two steps put into a new group': { change: (raw) => edit.wrap(raw, 'unit', 'lint', 'newg'), mayMove: ['unit', 'lint'] },
	'a group taken away': { change: (raw) => edit.unwrap(raw, 'review') },
	'a step of the clean-up': { change: (raw) => edit.after(raw, 'drop', 'new1') },
	'many at once': {
		change: (raw) => edit.group(edit.after(edit.after(edit.aside(edit.move(edit.without(raw, 'plan'), 'types', 'run'), 'open', 'new1'), 'fix', 'new2'), 'claim', 'new3'), 'push', 'newg', 2),
		mayMove: ['types'],
	},
};

const strip = (definition: WorkflowDefinition): Raw => ({
	nodes: definition.nodes.map(({ id, type, config, group }) => ({ id, type, config, ...(group ? { group } : {}) })),
	edges: definition.edges.map(({ id, from, to, when }) => ({ id, from, to, when })),
});

describe('[TC-PDAUTO-515] a definition saved without positions keeps the cards that are there and places the new ones', () => {
	for (const [name, { change, mayMove = [] }] of Object.entries(CHANGES)) {
		it(`${name}: what was there stays, and nothing touches`, () => {
			for (const [how, before] of arranged(base())) {
				const after = parse(change(base()), before.nodes);
				const said = `${name}, ${how}`;
				const old = new Map(before.nodes.map((node) => [node.id, node.position] as const));
				const stayed = after.nodes.filter((node) => old.has(node.id) && !mayMove.includes(node.id));
				expect(stayed.length, said).toBeGreaterThan(25);
				expect(Object.fromEntries(stayed.map((node) => [node.id, node.position])), said).toEqual(Object.fromEntries(stayed.map((node) => [node.id, old.get(node.id)])));
				expect(touching(after), said).toEqual([]);
				// Near: each new card within three columns of a card it is joined to.
				for (const node of after.nodes.filter((candidate) => !old.has(candidate.id) && candidate.type !== 'repeat')) {
					const joined = after.edges.flatMap((edge) => (edge.from === node.id ? [edge.to] : edge.to === node.id ? [edge.from] : [])).filter((id) => id !== node.group);
					if (joined.length > 0) expect(Math.min(...joined.map((id) => gapTo(after, node.id, id))), `${said}: ${node.id}`).toBeLessThan(3 * (NODE_WIDTH + 64));
				}
				// Saved once more, with or without positions, it is the same.
				expect(parse(strip(after), after.nodes), said).toEqual(after);
			}
		});
	}

	// 120 mixes over every arrangement: two to five seconds of plain computing, more on a busy CI machine.
	it('holds for any mix of changes to any of the arrangements', () => {
		const measured = { saves: 0, placed: 0 };
		for (let seed = 1; seed <= 120; seed++) {
			const next = random(seed);
			const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;
			for (const [how, before] of arranged(base())) {
				let raw = base();
				const mayMove = new Set<string>();
				for (let step = 0; step < 1 + Math.floor(next() * 5); step++) {
					const name = `n${step}`;
					const steps = raw.nodes.filter((node) => node.type === 'notify');
					const one = pick(steps);
					const kind = Math.floor(next() * 5);
					if (kind === 0 || kind === 4) raw = edit.after(raw, one.id, name);
					else if (kind === 1 && !raw.edges.some((edge) => edge.from === one.id && edge.when === 'failure')) raw = edit.aside(raw, one.id, name);
					else if (kind === 2 && !['clean', 'drop', 'undo', 'report'].includes(one.id) && one.group === undefined) raw = edit.group(raw, one.id, name, 1 + Math.floor(next() * 4));
					else if (kind === 3) {
						const to = pick(steps.filter((node) => node.id !== one.id));
						const cleanup = ['drop', 'undo', 'report'];
						const alone = one.group !== undefined && raw.nodes.filter((node) => node.group === one.group).length < 2;
						// One that others than its successor hang on would leave them unjoined; that is another file.
						const bare = !raw.edges.some((edge) => edge.from === one.id && edge.when !== 'success') && raw.edges.some((edge) => edge.from === one.id);
						if (!alone && bare && !cleanup.includes(one.id) && !cleanup.includes(to.id)) {
							raw = edit.move(raw, one.id, to.id);
							mayMove.add(one.id);
						}
					}
				}
				const parsed = parseWorkflow({ schema: WORKFLOW_SCHEMA, name: 'Issue', inputs: [], ...raw }, { placed: before.nodes });
				if (!parsed.ok) continue; // A mix the parser refuses (a loop, two entries in a group) is never saved.
				const after = parsed.definition;
				measured.saves += 1;
				const old = new Map(before.nodes.map((node) => [node.id, node] as const));
				for (const node of after.nodes) {
					const was = old.get(node.id);
					if (was && (was.group === node.group || !mayMove.has(node.id))) expect(node.position, `${how}, seed ${seed}: ${node.id}`).toEqual(was.position);
					if (!was) measured.placed += 1;
				}
				expect(touching(after), `${how}, seed ${seed}`).toEqual([]);
			}
		}
		expect(measured.saves).toBeGreaterThan(300);
		expect(measured.placed).toBeGreaterThan(600);
	}, 30_000);

	it('puts a step between two others beside the one it now leads to, and keeps the rest of the column', () => {
		const before = parse(base());
		const after = parse(edit.after(base(), 'unit', 'new1'), before.nodes);
		expect(at(after, 'new1')).toEqual({ x: at(before, 'lint').x + NODE_WIDTH + 64, y: at(before, 'lint').y });
	});

	it('keeps a step that changed its group where it is when nothing is in the way, and the cards of a group taken away', () => {
		const before = parse(base());
		const wrapped = parse(edit.wrap(base(), 'unit', 'lint', 'newg'), before.nodes);
		for (const id of ['unit', 'lint']) expect(at(wrapped, id)).toEqual(at(before, id));
		// The new frame is drawn around them where they stand, and its own position is its corner.
		expect(at(wrapped, 'newg')).toEqual({ x: at(before, 'unit').x - 16, y: at(before, 'unit').y - 40 });
		const apart = parse(edit.unwrap(base(), 'review'), before.nodes);
		for (const id of ['ask', 'answer', 'fix']) expect(at(apart, id)).toEqual(at(before, id));
	});

	it('of the steps that went into a group, places again only those that the frame cannot reach around', () => {
		const before = parse(base());
		// `types` stands right above the frame, `late` far below and beside the path: around it the frame would cover the path.
		const both = parse(edit.move(edit.move(base(), 'types', 'again'), 'late', 'types'), before.nodes);
		expect(at(both, 'late')).not.toEqual(at(before, 'late'));
		expect(touching(both)).toEqual([]);
		const near = moveTo(before, (node) => (node.id === 'types' ? { x: at(before, 'again').x + 320, y: at(before, 'again').y } : node.position));
		const one = parse(edit.move(edit.move(base(), 'types', 'again'), 'unit', 'types'), near.nodes);
		expect(at(one, 'types')).toEqual(at(near, 'types'));
		expect(at(one, 'unit')).not.toEqual(at(near, 'unit'));
		expect(touching(one)).toEqual([]);
		// Two that make a new group with cards between them: neither frame nor card is left over those.
		const between = parse(edit.wrap(edit.move(base(), 'types', 'build'), 'build', 'types', 'newg'), before.nodes);
		expect(touching(between)).toEqual([]);
	});

	it('keeps a group where its frame was when all its steps are new', () => {
		for (const [how, before] of arranged(base())) {
			const raw = JSON.parse(JSON.stringify(base()).replace(/\b(ask|answer|fix)\b/g, 'other-$1')) as Raw;
			const after = parse(raw, before.nodes);
			const [was, now] = [boxesOf(before).get('review')!, boxesOf(after).get('review')!];
			expect(touching(after), how).toEqual([]);
			if (how !== 'closer together') expect({ x: now.x, y: now.y }, how).toEqual({ x: was.x, y: was.y });
		}
	});

	it('gives the tidy-up rule its place when nothing was there, when no id is the same, and under layout auto', () => {
		const before = ARRANGED['moved about by hand']!(parse(base()));
		const rule = (definition: WorkflowDefinition): unknown => Object.fromEntries(layoutPositions(definition));
		const places = (definition: WorkflowDefinition): unknown => Object.fromEntries(definition.nodes.map((node) => [node.id, node.position]));
		expect(places(parse(base()))).toEqual(rule(before));
		expect(places(parse(base(), [{ ...before.nodes[0]!, id: 'other' }]))).toEqual(rule(before));
		const auto = parseWorkflow({ schema: WORKFLOW_SCHEMA, name: 'Issue', inputs: [], layout: 'auto', ...base() }, { placed: before.nodes });
		expect(auto.ok && places(auto.definition)).toEqual(rule(before));
		// And the positions a definition gives win over what was there, as before.
		const given = parseWorkflow({ schema: WORKFLOW_SCHEMA, name: 'Issue', inputs: [], nodes: parse(base()).nodes, edges: base().edges }, { placed: before.nodes });
		expect(given.ok && places(given.definition)).toEqual(rule(before));
	});

	it('still refuses some positions and not others', () => {
		const before = parse(base());
		const raw = base();
		const mixed = parseWorkflow({ schema: WORKFLOW_SCHEMA, name: 'Issue', inputs: [], edges: raw.edges, nodes: raw.nodes.map((node) => (node.id === 'start' ? { ...node, position: { x: 0, y: 0 } } : node)) }, { placed: before.nodes });
		expect(mixed.ok ? [] : [...new Set(mixed.issues.map((issue) => issue.code))]).toEqual(['POSITION_MISSING']);
	});

	it('puts a whole clean-up that is new to the right of everything, and everything new beside a clean-up that stays', () => {
		const cleanup = ['clean', 'drop', 'undo', 'report'];
		const only = (raw: Raw, keep: (id: string) => boolean): Raw => ({ nodes: raw.nodes.filter((node) => keep(node.id)), edges: raw.edges.filter((edge) => keep(edge.from) && keep(edge.to)) });
		const before = ARRANGED['moved about by hand']!(parse(only(base(), (id) => !cleanup.includes(id))));
		const added = parse(base(), before.nodes);
		const right = Math.max(...before.nodes.map((node) => node.position.x + NODE_WIDTH));
		for (const id of cleanup) expect(at(added, id).x).toBeGreaterThan(right);
		expect(touching(added)).toEqual([]);
		const full = ARRANGED['moved about by hand']!(parse(base()));
		const renamed: Raw = JSON.parse(JSON.stringify(base(), (key, value: unknown) => (['id', 'from', 'to', 'group'].includes(key) && typeof value === 'string' && !cleanup.some((id) => value.includes(id)) ? `z${value}` : value))) as Raw;
		const rewritten = parse(renamed, full.nodes);
		for (const id of cleanup) expect(at(rewritten, id)).toEqual(at(full, id));
		expect(touching(rewritten)).toEqual([]);
	});

	it('leaves two cards a person stood on each other where they are, and places around them', () => {
		const placed = parse(base());
		const before = moveTo(placed, (node) => (node.id === 'late' ? at(placed, 'warn') : node.position));
		const after = parse(edit.after(base(), 'warn', 'new1'), before.nodes);
		expect(touching(after)).toEqual(touching(before));
		expect(at(after, 'late')).toEqual(at(placed, 'warn'));
		// Out of their group, they still stand as they stood.
		const inside = moveTo(placed, (node) => (node.id === 'fix' ? at(placed, 'answer') : node.position));
		const out = parse(edit.unwrap(base(), 'review'), inside.nodes);
		for (const id of ['ask', 'answer', 'fix']) expect(at(out, id)).toEqual(at(inside, id));
	});

	it('lets a frame grow that stands close to a card or over one already, away from the others', () => {
		const raw: Raw = {
			nodes: [{ id: 'start', type: 'trigger.manual', config: {} }, { id: 'loop', type: 'repeat', config: { max: 2 } }, note('one', 'loop'), note('down'), note('left'), note('right')],
			edges: [line('start', 'loop'), line('one', 'loop'), line('loop', 'down', 'done'), line('down', 'left'), line('left', 'right')],
		};
		// 5 pixels beside the frame, and 16 pixels into it.
		for (const x of [261, 240]) {
			const places: Record<string, { x: number; y: number }> = { start: { x: 16, y: -160 }, loop: { x: 0, y: 0 }, one: { x: 16, y: 40 }, down: { x: 16, y: 216 }, left: { x: -229, y: 40 }, right: { x, y: 40 } };
			const before = moveTo(parse(raw), (node) => places[node.id]!);
			const after = parse(edit.after(raw, 'one', 'two'), before.nodes);
			expect(touching(after), String(x)).toEqual(touching(before));
		}
	});

	it('moves nothing for a group with no room on any side: its new step stands clear of its other steps', () => {
		const raw: Raw = {
			nodes: [{ id: 'start', type: 'trigger.manual', config: {} }, { id: 'loop', type: 'repeat', config: { max: 2 } }, note('one', 'loop'), note('two', 'loop'), note('up'), note('down'), note('left'), note('right')],
			edges: [line('start', 'loop'), line('one', 'two'), line('two', 'loop'), line('loop', 'up', 'done'), line('up', 'down'), line('down', 'left'), line('left', 'right')],
		};
		const places: Record<string, { x: number; y: number }> = { start: { x: 0, y: -900 }, loop: { x: 0, y: 0 }, one: { x: 16, y: 40 }, two: { x: 16, y: 170 }, up: { x: 16, y: -80 }, down: { x: 16, y: 266 }, left: { x: -240, y: 40 }, right: { x: 272, y: 40 } };
		const before = moveTo(parse(raw), (node) => places[node.id]!);
		expect(touching(before)).toEqual([]);
		// Right below `one` is where `two` stands, and there is no room between them.
		const after = parse(edit.after(raw, 'one', 'mid'), before.nodes);
		for (const node of before.nodes) expect(at(after, node.id)).toEqual(places[node.id]);
		const mid = at(after, 'mid');
		for (const id of ['one', 'two']) expect(Math.abs(at(after, id).x - mid.x) > NODE_WIDTH || Math.abs(at(after, id).y - mid.y) > NODE_HEIGHT, id).toBe(true);
	});

	it('answers for cards at the end of the number range, and in good time at the limit of 100 cards', () => {
		const raw: Raw = { nodes: [{ id: 'start', type: 'trigger.manual', config: {} }, note('a'), note('b')], edges: [line('start', 'a'), line('a', 'b')] };
		const far = moveTo(parse(raw), (node) => ({ x: node.id === 'b' ? 1e308 : -1e308, y: 1e308 }));
		for (const node of parse(edit.after(raw, 'a', 'c'), far.nodes).nodes) expect(Number.isFinite(node.position.x) && Number.isFinite(node.position.y), node.id).toBe(true);

		// Half of them new, around cards strewn about: 100 cards, half in one group.
		const next = random(3);
		const ids = Array.from({ length: 49 }, (_, index) => `s${index}`);
		const body = Array.from({ length: 49 }, (_, index) => `g${index}`);
		const path = (...list: string[]): RawEdge[] => list.slice(1).map((id, index) => line(list[index]!, id));
		const big: Raw = {
			nodes: [{ id: 'start', type: 'trigger.manual', config: {} }, { id: 'loop', type: 'repeat', config: { max: 2 } }, ...ids.map((id) => note(id)), ...body.map((id) => note(id, 'loop'))],
			edges: [...path('start', ...ids, 'loop'), ...path(...body, 'loop')],
		};
		const strewn = moveTo(parse(big), () => ({ x: Math.round(next() * 9_000), y: Math.round(next() * 9_000) }));
		const started = performance.now();
		const after = parse(big, strewn.nodes.filter((_, index) => index % 2 === 0 || index < 2));
		const took = performance.now() - started;
		expect(after.nodes).toHaveLength(100);
		expect(took).toBeLessThan(5_000);
	});
});
