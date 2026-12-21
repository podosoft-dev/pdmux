/**
 * Where the tidy-up puts each card. The editor's Tidy up and the server (a definition saved
 * without positions) run this one rule. Where an earlier version has positions, the server
 * places only what is new (`workflow-layout-kept.ts`).
 *
 * ⚠ THE MAIN PATH IS ONE STRAIGHT COLUMN AND EVERY BRANCH STEPS OUT TO THE RIGHT. A
 * general graph layout (dagre, before 2026-12-12) balanced the cards around their
 * neighbours, so a 21-step issue workflow drifted diagonally down the canvas, and the
 * eight `failure` lines into one 'blocked' card fanned across it. People asked for a
 * layout they can read, 'especially the branches'. So the layout first decides which
 * path is the main one (`mainPath`), stands it in column 0, and gives every other card a
 * column of its own lane to the right, where the lines into it run without crossing a card.
 *
 * Lines run at right angles and turn only in the gaps between rows (`routeEdges`), so a
 * branch leaves its card, turns right in the gap below it, and goes down its own lane.
 * Every function is pure and judged on positions alone, without a browser.
 *
 * ⚠ THE CLEAN-UP IS A SECOND GRAPH, LAID OUT ON ITS OWN AND TO THE RIGHT OF THE FIRST. Its
 * entry is a second root with no line into it, and no line joins the two graphs. Laid out as
 * one graph, the entry took the first free column beside the main path, and the main graph's
 * branches then ran their lanes around or through it. So each graph is placed alone, the
 * clean-up starts a column gap past the main graph's last column, and a line routes around
 * the cards of its own graph only.
 *
 * ⚠ A REPEAT GROUP IS A FRAME, AND ITS STEPS ARE A GRAPH OF THEIR OWN INSIDE IT. No line crosses
 * the frame (the parser refuses one), so the frame is laid out as one card of the outer graph,
 * as big as its steps need, and its steps are laid out inside it the same way. The row and the
 * column the frame stands in grow to its size, so nothing outside lands on it. Its 'again'
 * lines are not drawn at all: a line back up to the frame would run across the cards it frames,
 * so the step it leaves carries a small return mark instead (canvas-model.ts).
 */
import { cleanupNodeIds, edgeConditions, effectiveEdges, isTriggerType, REPEAT_TYPE, type WorkflowDefinition, type WorkflowEdge, type WorkflowNode } from './workflow-definition.js';

/** The card the canvas draws. Layout and insertion place nodes by it. */
export const NODE_WIDTH = 224;
export const NODE_HEIGHT = 64;
/** Between rows: a condition's label and the '+' sit here, and lines turn here. */
export const ROW_GAP = 96;
/** Between columns: the lanes lines run down. */
export const COLUMN_GAP = 64;
/** A repeat group's frame: room on each side of its steps, and its header above them. */
export const FRAME_PAD = 16;
export const FRAME_HEADER = 40;

export type Point = { x: number; y: number };
export type Rect = { x: number; y: number; width: number; height: number };

/**
 * Where a repeat group's frame is drawn: around its steps where they are, with its header above
 * them; an empty group, at its own position with room for one card.
 */
export function frameBox(definition: Pick<WorkflowDefinition, 'nodes'>, group: WorkflowNode): Rect {
	const inside = definition.nodes.filter((node) => node.group === group.id);
	if (inside.length === 0) return { x: group.position.x, y: group.position.y, width: NODE_WIDTH + FRAME_PAD * 2, height: FRAME_HEADER + NODE_HEIGHT + FRAME_PAD };
	return frameAround(inside.map(cardRect));
}

/** The frame around steps that stand where `steps` says (at least one). */
export function frameAround(steps: readonly Rect[]): Rect {
	const x = Math.min(...steps.map((step) => step.x)) - FRAME_PAD;
	const y = Math.min(...steps.map((step) => step.y)) - FRAME_HEADER;
	const right = Math.max(...steps.map((step) => step.x + step.width)) + FRAME_PAD;
	const bottom = Math.max(...steps.map((step) => step.y + step.height)) + FRAME_PAD;
	return { x, y, width: right - x, height: bottom - y };
}

/** Whether two boxes touch or overlap: meeting along an edge or a corner counts. */
export const boxesMeet = (a: Rect, b: Rect): boolean => a.x <= b.x + b.width && b.x <= a.x + a.width && a.y <= b.y + b.height && b.y <= a.y + a.height;

/** Where each node is drawn: a card's own box, a repeat group's frame. */
export function boxesOf(definition: Pick<WorkflowDefinition, 'nodes'>): Map<string, Rect> {
	return new Map(definition.nodes.map((node) => [node.id, node.type === REPEAT_TYPE ? frameBox(definition, node) : cardRect(node)] as const));
}

/**
 * The cards that touch or overlap another card of their own group, at the size the canvas draws them
 * (`NODE_WIDTH` by `NODE_HEIGHT`, a repeat group at its frame). Two boxes touch when they meet along
 * an edge or a corner, so a gap of 0 counts and a gap of 1px does not. A group's frame and the cards
 * it frames are not crowded, and the cards of two different groups are not compared. In node order.
 */
export function crowdedCards(definition: Pick<WorkflowDefinition, 'nodes'>): string[] {
	const boxes = boxesOf(definition);
	const crowded = new Set<string>();
	const { nodes } = definition;
	for (let i = 0; i < nodes.length; i++) {
		for (let j = i + 1; j < nodes.length; j++) {
			const left = nodes[i];
			const right = nodes[j];
			if (!left || !right || left.group !== right.group) continue;
			const a = boxes.get(left.id);
			const b = boxes.get(right.id);
			if (!a || !b) continue;
			if (boxesMeet(a, b)) {
				crowded.add(left.id);
				crowded.add(right.id);
			}
		}
	}
	return nodes.filter((node) => crowded.has(node.id)).map((node) => node.id);
}

/** The conditions a node branches on, beyond plain success and failure, in its spec's order. */
function branchesOf(node: WorkflowNode | undefined): string[] {
	if (!node) return [];
	return edgeConditions(node).filter((when) => when !== 'success' && when !== 'failure');
}

interface Forward {
	/** Edges that run forward; an edge closing a cycle (a draft can have one) is left out. */
	edges: WorkflowEdge[];
	outOf: Map<string, WorkflowEdge[]>;
	into: Map<string, WorkflowEdge[]>;
}

function forwardEdges(definition: WorkflowDefinition): Forward {
	const ids = new Set(definition.nodes.map((node) => node.id));
	const all = definition.edges.filter((edge) => ids.has(edge.from) && ids.has(edge.to) && edge.from !== edge.to);
	const outAll = new Map<string, WorkflowEdge[]>();
	for (const edge of all) outAll.set(edge.from, [...(outAll.get(edge.from) ?? []), edge]);
	// Depth-first from the trigger, then from anything not reached: an edge into a node
	// still on the stack closes a cycle.
	const state = new Map<string, 'open' | 'done'>();
	const back = new Set<string>();
	const roots = [...definition.nodes].sort((left, right) => Number(isTriggerType(right.type)) - Number(isTriggerType(left.type)));
	for (const root of roots) {
		if (state.has(root.id)) continue;
		const stack: Array<{ id: string; next: number }> = [{ id: root.id, next: 0 }];
		state.set(root.id, 'open');
		while (stack.length > 0) {
			const top = stack[stack.length - 1]!;
			const out = outAll.get(top.id) ?? [];
			const edge = out[top.next];
			if (!edge) {
				state.set(top.id, 'done');
				stack.pop();
				continue;
			}
			top.next += 1;
			const seen = state.get(edge.to);
			if (seen === 'open') back.add(edge.id);
			else if (!seen) {
				state.set(edge.to, 'open');
				stack.push({ id: edge.to, next: 0 });
			}
		}
	}
	const edges = all.filter((edge) => !back.has(edge.id));
	const outOf = new Map<string, WorkflowEdge[]>();
	const into = new Map<string, WorkflowEdge[]>();
	for (const edge of edges) {
		outOf.set(edge.from, [...(outOf.get(edge.from) ?? []), edge]);
		into.set(edge.to, [...(into.get(edge.to) ?? []), edge]);
	}
	return { edges, outOf, into };
}

/** Each node's row: one below the lowest of the nodes that lead to it (longest path). */
function ranksOf(definition: WorkflowDefinition, forward: Forward): Map<string, number> {
	const rank = new Map<string, number>();
	const waiting = new Map(definition.nodes.map((node) => [node.id, forward.into.get(node.id)?.length ?? 0] as const));
	const ready = definition.nodes.filter((node) => waiting.get(node.id) === 0).map((node) => node.id);
	for (const id of ready) rank.set(id, 0);
	while (ready.length > 0) {
		const id = ready.shift()!;
		for (const edge of forward.outOf.get(id) ?? []) {
			rank.set(edge.to, Math.max(rank.get(edge.to) ?? 0, (rank.get(id) ?? 0) + 1));
			const left = (waiting.get(edge.to) ?? 1) - 1;
			waiting.set(edge.to, left);
			if (left === 0) ready.push(edge.to);
		}
	}
	return rank;
}

/** How many steps the longest path from each node still has. */
function depthsOf(definition: WorkflowDefinition, forward: Forward, rank: ReadonlyMap<string, number>): Map<string, number> {
	const depth = new Map<string, number>();
	const byRank = [...definition.nodes].sort((left, right) => (rank.get(right.id) ?? 0) - (rank.get(left.id) ?? 0));
	for (const node of byRank) {
		const next = (forward.outOf.get(node.id) ?? []).map((edge) => (depth.get(edge.to) ?? 0) + 1);
		depth.set(node.id, Math.max(0, ...next));
	}
	return depth;
}

/** How strongly an edge carries on the main path; the strongest edge out of a node is followed. */
export function edgePrimacy(edge: Pick<WorkflowEdge, 'when'>, source: Pick<WorkflowNode, 'type' | 'config'> | undefined): number {
	if (edge.when === 'failure') return 0;
	// `success` and a node's first own branch are both its go-ahead: they weigh the same, and the one that leads furthest wins.
	if (edge.when === 'success') return 3;
	// A condition's two sides are the results of a test: neither is a go-ahead, so they weigh the same.
	if (source?.type === 'condition') return 3;
	return branchesOf(source as WorkflowNode | undefined).indexOf(edge.when) === 0 ? 3 : 1;
}

/**
 * The edge a node's main path follows, out of the edges that lead somewhere new. In order: the edge that
 * states it (`main`); then `success` and the node's first own branch (`idle`, `found`, an approval's first
 * answer), which weigh the same, and at a `condition` both of its sides (a test's two results carry no
 * go-ahead), the one that leads furthest winning; a `failure` last. Among equals, the one that leads
 * furthest, then (at a condition) the branch that comes first in the node's order (`true` before
 * `false`), then the one written first.
 */
function chosenEdge(options: readonly WorkflowEdge[], source: WorkflowNode | undefined, depth: ReadonlyMap<string, number>): WorkflowEdge | undefined {
	const stated = options.find((edge) => edge.main === true);
	if (stated) return stated;
	const branches = branchesOf(source);
	const position = (edge: WorkflowEdge): number => {
		if (source?.type !== 'condition') return 0;
		const at = branches.indexOf(edge.when);
		return at < 0 ? branches.length : at;
	};
	let best: WorkflowEdge | undefined;
	for (const edge of options) {
		if (!best) {
			best = edge;
			continue;
		}
		const strength = edgePrimacy(edge, source) - edgePrimacy(best, source);
		const reach = (depth.get(edge.to) ?? 0) - (depth.get(best.to) ?? 0);
		if (strength > 0 || (strength === 0 && (reach > 0 || (reach === 0 && position(edge) < position(best))))) best = edge;
	}
	return best;
}

/** The main path: from the trigger, each step follows the edge `chosenEdge` picks. */
export function mainPath(definition: WorkflowDefinition): string[] {
	const forward = forwardEdges(definition);
	const rank = ranksOf(definition, forward);
	const depth = depthsOf(definition, forward, rank);
	const byId = new Map(definition.nodes.map((node) => [node.id, node] as const));
	const start = definition.nodes.find((node) => isTriggerType(node.type)) ?? definition.nodes.find((node) => !forward.into.has(node.id));
	if (!start) return [];
	const path = [start.id];
	const on = new Set(path);
	for (let current = start.id; ; ) {
		const options = (forward.outOf.get(current) ?? []).filter((edge) => !on.has(edge.to));
		const best = chosenEdge(options, byId.get(current), depth);
		if (!best) return path;
		path.push(best.to);
		on.add(best.to);
		current = best.to;
	}
}

/**
 * Every node's place: the main path down column 0, each other node in the first column
 * to the right whose lane is free from the row its first line arrives from down to its
 * own row (and on to where it rejoins the main path). The longest lanes are placed first,
 * so a card many branches end in (a 'blocked' step) sits next to the main path. A clean-up
 * graph is placed the same way, on its own, starting two column gaps right of the rest.
 *
 * A step's default branches place it like the lines they are (`effectiveEdges`): a step only a
 * default leads to sits below the steps that inherit it, not beside the trigger. They are not
 * drawn, so the lanes they keep clear stay empty in the editor and hold the line a run took.
 */
export function layoutPositions(given: WorkflowDefinition): Map<string, Point> {
	const definition = { ...given, edges: effectiveEdges(given) };
	delete definition.defaults;
	const { main, cleanup } = splitCleanup(definition);
	const positions = placeFramed(main);
	if (cleanup.nodes.length === 0) return positions;
	// A frame reaches its padding past the cards in it; an empty one, its padding on both sides.
	const reach = (id: string): number => {
		const node = main.nodes.find((candidate) => candidate.id === id);
		if (node?.group !== undefined) return NODE_WIDTH + FRAME_PAD;
		return node?.type === REPEAT_TYPE ? NODE_WIDTH + FRAME_PAD * 2 : NODE_WIDTH;
	};
	const right = Math.max(0, ...[...positions].map(([id, point]) => point.x + reach(id)));
	const offset = positions.size === 0 ? 0 : right + COLUMN_GAP * 2;
	for (const [id, point] of placeGraph(cleanup)) positions.set(id, { x: point.x + offset, y: point.y });
	return positions;
}

/** The main graph and the clean-up graph, each with only the edges inside it. */
function splitCleanup(definition: WorkflowDefinition): { main: WorkflowDefinition; cleanup: WorkflowDefinition } {
	const ids = cleanupNodeIds(definition);
	const inside = (edge: WorkflowEdge): boolean => ids.has(edge.from) && ids.has(edge.to);
	const outside = (edge: WorkflowEdge): boolean => !ids.has(edge.from) && !ids.has(edge.to);
	return {
		main: { ...definition, nodes: definition.nodes.filter((node) => !ids.has(node.id)), edges: definition.edges.filter(outside) },
		cleanup: { ...definition, nodes: definition.nodes.filter((node) => ids.has(node.id)), edges: definition.edges.filter(inside) },
	};
}

/**
 * Places a graph with repeat groups in it: the groups' steps inside their frames, each frame as
 * one card of the graph around it, and every row and column a frame stands in as big as it.
 */
function placeFramed(definition: WorkflowDefinition): Map<string, Point> {
	const groups = definition.nodes.filter((node) => node.type === REPEAT_TYPE);
	if (groups.length === 0) return placeGraph(definition);
	const outerIds = new Set(definition.nodes.filter((node) => node.group === undefined).map((node) => node.id));
	const outer = { ...definition, nodes: definition.nodes.filter((node) => outerIds.has(node.id)), edges: definition.edges.filter((edge) => outerIds.has(edge.from) && outerIds.has(edge.to)) };
	const base = placeGraph(outer);
	const stepX = NODE_WIDTH + COLUMN_GAP;
	const stepY = NODE_HEIGHT + ROW_GAP;
	const wider = new Map<number, number>();
	const taller = new Map<number, number>();
	const bodies = new Map<string, Map<string, Point>>();
	for (const group of groups) {
		const ids = new Set(definition.nodes.filter((node) => node.group === group.id).map((node) => node.id));
		const body = placeGraph({ ...definition, nodes: definition.nodes.filter((node) => ids.has(node.id)), edges: definition.edges.filter((edge) => ids.has(edge.from) && ids.has(edge.to)) });
		bodies.set(group.id, body);
		const width = Math.max(NODE_WIDTH, ...[...body.values()].map((point) => point.x + NODE_WIDTH)) + FRAME_PAD * 2;
		const height = Math.max(NODE_HEIGHT, ...[...body.values()].map((point) => point.y + NODE_HEIGHT)) + FRAME_HEADER + FRAME_PAD;
		const at = base.get(group.id) ?? { x: 0, y: 0 };
		const column = Math.round(at.x / stepX);
		const row = Math.round(at.y / stepY);
		// The frame starts its padding left of its column, into the gap, so its first step stands in
		// the column and a frame of one column is centred on it like a card.
		wider.set(column, Math.max(wider.get(column) ?? 0, width - NODE_WIDTH - FRAME_PAD));
		taller.set(row, Math.max(taller.get(row) ?? 0, height - NODE_HEIGHT));
	}
	const before = (grown: ReadonlyMap<number, number>, index: number): number => [...grown].reduce((sum, [at, extra]) => sum + (at < index ? extra : 0), 0);
	const positions = new Map<string, Point>();
	for (const [id, at] of base) {
		const x = at.x + before(wider, Math.round(at.x / stepX)) - (byType(definition, id) === REPEAT_TYPE ? FRAME_PAD : 0);
		positions.set(id, { x, y: at.y + before(taller, Math.round(at.y / stepY)) });
	}
	for (const group of groups) {
		const frame = positions.get(group.id) ?? { x: 0, y: 0 };
		for (const [id, at] of bodies.get(group.id) ?? []) positions.set(id, { x: frame.x + FRAME_PAD + at.x, y: frame.y + FRAME_HEADER + at.y });
	}
	return positions;
}

function byType(definition: WorkflowDefinition, id: string): string | undefined {
	return definition.nodes.find((node) => node.id === id)?.type;
}

function placeGraph(definition: WorkflowDefinition): Map<string, Point> {
	const forward = forwardEdges(definition);
	const rank = ranksOf(definition, forward);
	const spine = mainPath(definition);
	const onSpine = new Set(spine);
	const column = new Map<string, number>(spine.map((id) => [id, 0] as const));
	const order = new Map(definition.nodes.map((node, index) => [node.id, index] as const));

	// Rows each node keeps clear in its column: from below its first source to its own row,
	// and down to just above a main-path node it leads back to.
	const lane = (id: string): { from: number; to: number } => {
		const own = rank.get(id) ?? 0;
		const sources = (forward.into.get(id) ?? []).map((edge) => rank.get(edge.from) ?? 0);
		const rejoins = (forward.outOf.get(id) ?? []).filter((edge) => onSpine.has(edge.to)).map((edge) => (rank.get(edge.to) ?? 0) - 1);
		return { from: sources.length > 0 ? Math.min(...sources) + 1 : own, to: Math.max(own, ...rejoins) };
	};
	const taken = new Map<number, Array<{ from: number; to: number }>>();
	const free = (col: number, rows: { from: number; to: number }): boolean =>
		(taken.get(col) ?? []).every((used) => rows.to < used.from || rows.from > used.to);

	const rest = definition.nodes.filter((node) => !onSpine.has(node.id)).map((node) => ({ id: node.id, rows: lane(node.id) }));
	rest.sort((left, right) =>
		(right.rows.to - right.rows.from) - (left.rows.to - left.rows.from)
		|| (rank.get(left.id) ?? 0) - (rank.get(right.id) ?? 0)
		|| (order.get(left.id) ?? 0) - (order.get(right.id) ?? 0));
	for (const { id, rows } of rest) {
		// Under a side node that leads to it, when that lane is free: a side chain stays a column.
		const beside = (forward.into.get(id) ?? []).map((edge) => column.get(edge.from)).filter((col): col is number => col !== undefined && col > 0);
		let chosen = beside.find((col) => free(col, rows));
		for (let col = 1; chosen === undefined; col++) if (free(col, rows)) chosen = col;
		column.set(id, chosen);
		taken.set(chosen, [...(taken.get(chosen) ?? []), rows]);
	}

	const positions = new Map<string, Point>();
	for (const node of definition.nodes) {
		positions.set(node.id, { x: (column.get(node.id) ?? 0) * (NODE_WIDTH + COLUMN_GAP), y: (rank.get(node.id) ?? 0) * (NODE_HEIGHT + ROW_GAP) });
	}
	return positions;
}

/** Where a card stands, at the size the canvas draws it. */
export const cardRect = (node: Pick<WorkflowNode, 'position'>): Rect => ({ x: node.position.x, y: node.position.y, width: NODE_WIDTH, height: NODE_HEIGHT });

/** A definition with no `position` on any node and nothing else left out, as `positions=omit` reads it. */
export function withoutPositions<T extends { nodes: readonly object[]; blocks?: readonly { nodes: readonly object[] }[] }>(definition: T): T {
	return {
		...definition,
		...(definition.blocks ? { blocks: definition.blocks.map(withoutPositions) } : {}),
		nodes: definition.nodes.map((node) => Object.fromEntries(Object.entries(node).filter(([key]) => key !== 'position'))),
	};
}
