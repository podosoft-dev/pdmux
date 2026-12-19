/**
 * Where the cards of a definition saved without positions go when an earlier version of it has some.
 *
 * ⚠ A CARD THAT IS ALREADY THERE STAYS WHERE IT IS. Somebody may have arranged the cards by hand, and a
 * file that names no position (one kept in git, say) does not say otherwise. Only what is new is placed:
 * next to the card it is joined to, as far from it as the tidy-up rule (`layoutPositions`) would put it,
 * or at the nearest place where it touches no card and no repeat group's frame. A card that went into a
 * group or came out of one stays as well when nothing is in the way there, and is placed like a new one
 * when it is, because a frame reaches around its steps wherever they stand.
 *
 * A new step in a group makes the frame bigger, so it goes where the frame can grow. A frame shut in on
 * all four sides has no such place: the step then stands clear of the other steps and the frame covers
 * a card, since the only way out would be to move what a person arranged.
 */
import { cleanupNodeIds, effectiveEdges, REPEAT_TYPE, type WorkflowDefinition, type WorkflowNode } from './workflow-definition.js';
import { boxesMeet, boxesOf, cardRect, COLUMN_GAP, FRAME_HEADER, FRAME_PAD, frameAround, layoutPositions, NODE_HEIGHT, NODE_WIDTH, ROW_GAP, type Point, type Rect } from './workflow-layout.js';

/** How many places across and down are tried around the wanted one, at each spacing: a save stays quick at 100 cards. */
const TRIED_ACROSS = 24;
const TRIED_DOWN = 48;

interface Spacing {
	/** The least room to another box, across and down. */
	x: number;
	y: number;
	/** The room a place beside a box is looked for at. */
	aside: number;
	/** What a place at this spacing costs, in pixels of distance: room around a card is worth going further for. */
	cost: number;
}

/** From the room the tidy-up rule leaves to the least at which two cards still read as two. */
const spacings = (): Spacing[] => [
	// A frame reaches its padding into the gap between two columns.
	{ x: COLUMN_GAP - FRAME_PAD, y: ROW_GAP, aside: COLUMN_GAP, cost: 0 },
	{ x: 32, y: 32, aside: 32, cost: 300 },
	{ x: 16, y: 16, aside: 16, cost: 900 },
	{ x: 8, y: 8, aside: 8, cost: 1_200 },
];

/** How far apart two boxes are on each axis; negative where they share it. */
const apart = (a: Rect, b: Rect): Point => ({
	x: Math.max(b.x - (a.x + a.width), a.x - (b.x + b.width)),
	y: Math.max(b.y - (a.y + a.height), a.y - (b.y + b.height)),
});

const cardAt = (position: Point): Rect => cardRect({ position });

/** On one axis: where a box of `size` stands to `now` as it stood to `was` in the tidy-up rule. */
function along(at: number, size: number, was: { at: number; size: number }, now: { at: number; size: number }): number {
	if (at >= was.at + was.size) return now.at + now.size + (at - was.at - was.size);
	if (at + size <= was.at) return now.at - (was.at - at - size) - size;
	return now.at + (at - was.at);
}

const standing = (box: Rect, was: Rect, now: Rect): Point => ({
	x: along(box.x, box.width, { at: was.x, size: was.width }, { at: now.x, size: now.width }),
	y: along(box.y, box.height, { at: was.y, size: was.height }, { at: now.y, size: now.height }),
});

/** The steps of a frame that has to grow around a new one, and the boxes it may not reach. */
interface Growing {
	steps: readonly Rect[];
	outside: readonly Rect[];
}

/** The `count` values nearest to `wanted`, and always the lowest and the highest, where nothing is in the way. */
function nearest(values: readonly number[], wanted: number, count: number): number[] {
	const all = [...new Set(values.map(Math.round))].sort((left, right) => left - right);
	if (all.length <= count) return all;
	const near = [...all].sort((left, right) => Math.abs(left - wanted) - Math.abs(right - wanted)).slice(0, count);
	return [...new Set([...near, all[0]!, all[all.length - 1]!])];
}

/**
 * The best place for a box: the nearest to `wanted` that keeps a spacing from every box of `taken`
 * and, for a step, keeps its frame off what stands around it. Branches step out to the right and
 * lines run down, so a place to the left or above costs more. Null when there is none.
 */
function freePlace(size: { width: number; height: number }, wanted: Point, taken: readonly Rect[], growing?: Growing): Point | null {
	const now = growing ? frameAround(growing.steps) : null;
	const clear = (box: Rect, by: Spacing): boolean => {
		for (const other of taken) {
			const gap = apart(box, other);
			if (gap.x < by.x && gap.y < by.y) return false;
		}
		if (!growing || !now) return true;
		const frame = frameAround([...growing.steps, box]);
		for (const other of growing.outside) {
			const gap = apart(frame, other);
			if (gap.x >= by.x || gap.y >= by.y) continue;
			// Closer than that already: the frame may stay so, and not come closer. Over it already: the step stays off it.
			const was = apart(now, other);
			if ((gap.x > 0 && gap.x >= was.x) || (gap.y > 0 && gap.y >= was.y)) continue;
			const own = apart(box, other);
			if (was.x > 0 || was.y > 0 || (own.x < by.x && own.y < by.y)) return false;
		}
		return true;
	};
	let best: { at: Point; cost: number } | null = null;
	for (const by of spacings()) {
		const across = [wanted.x];
		const down = [wanted.y];
		for (const box of taken) {
			across.push(box.x, box.x + box.width + by.aside, box.x - by.aside - size.width);
			down.push(box.y, box.y + box.height + by.y, box.y - by.y - size.height);
		}
		for (const box of growing?.outside ?? []) {
			across.push(box.x - by.aside - FRAME_PAD - size.width, box.x + box.width + by.aside + FRAME_PAD);
			down.push(box.y - by.y - FRAME_PAD - size.height, box.y + box.height + by.y + FRAME_HEADER);
		}
		for (const x of nearest(across, wanted.x, TRIED_ACROSS)) {
			for (const y of nearest(down, wanted.y, TRIED_DOWN)) {
				const right = x - wanted.x;
				const below = y - wanted.y;
				const cost = by.cost + (right < 0 ? -2 * right : right) + (below < 0 ? -3 * below : below);
				if ((best === null || cost < best.cost) && clear({ x, y, width: size.width, height: size.height }, by)) best = { at: { x, y }, cost };
			}
		}
	}
	return best?.at ?? null;
}

/**
 * Every node's place: what `before` (the nodes of the version this one replaces) has for the nodes that
 * are in it, and a place of their own for the rest. With no node in common it is the tidy-up rule's.
 */
export function placeNewNodes(definition: WorkflowDefinition, before: readonly WorkflowNode[]): Map<string, Point> {
	const auto = layoutPositions(definition);
	const old = new Map(before.map((node) => [node.id, node] as const));
	if (!definition.nodes.some((node) => old.has(node.id))) return auto;

	const autoBoxes = boxesOf({ nodes: definition.nodes.map((node) => ({ ...node, position: auto.get(node.id) ?? node.position })) });
	const oldBoxes = boxesOf({ nodes: [...before] });
	const cleanup = cleanupNodeIds(definition);
	const steps = new Map<string, WorkflowNode[]>();
	for (const node of definition.nodes) if (node.group !== undefined) steps.set(node.group, [...(steps.get(node.group) ?? []), node]);
	const into = new Map<string, Set<string>>();
	for (const { from, to } of effectiveEdges(definition)) into.set(to, (into.get(to) ?? new Set()).add(from));
	const leads = (from: string, to: string): boolean => into.get(to)?.has(from) ?? false;
	const joins = (left: string, right: string): boolean => leads(left, right) || leads(right, left);

	/** Where the cards stand; a frame is where its steps are, so it has no entry of its own. */
	const places = new Map<string, Point>();
	const boxOf = (node: WorkflowNode): Rect | null => {
		if (node.type !== REPEAT_TYPE) {
			const at = places.get(node.id);
			return at ? cardAt(at) : null;
		}
		const inside = stepsIn(node.id);
		return inside.length > 0 ? frameAround(inside) : null;
	};
	const stepsIn = (group: string, but?: ReadonlySet<string>): Rect[] =>
		(steps.get(group) ?? []).flatMap((step) => {
			const at = but?.has(step.id) ? undefined : places.get(step.id);
			return at ? [cardAt(at)] : [];
		});
	/** The boxes that stand on one level: in one group, or outside every group. */
	const boxesIn = (group: string | undefined, but?: string): Rect[] =>
		definition.nodes.flatMap((node) => {
			const box = node.group === group && node.id !== but ? boxOf(node) : null;
			return box ? [box] : [];
		});

	// What was there stays. A card on another level than before (in a group, out of one, or no frame any more) is looked at below.
	const moved = new Set<string>();
	for (const node of definition.nodes) {
		const was = old.get(node.id);
		if (!was || node.type === REPEAT_TYPE) continue;
		places.set(node.id, was.position);
		if (was.group !== node.group || was.type === REPEAT_TYPE) moved.add(node.id);
	}

	/** Whether a frame around `around` would come over a box that the frame around `without` does not. */
	const reaches = (group: string, around: readonly Rect[], without: readonly Rect[]): boolean =>
		boxesIn(undefined, group).some((box) => boxesMeet(frameAround(around), box) && !(without.length > 0 && boxesMeet(frameAround(without), box)));
	for (const node of definition.nodes) {
		if (!moved.has(node.id)) continue;
		const card = cardAt(places.get(node.id)!);
		const others = definition.nodes.filter((other) => other.id !== node.id && other.group === node.group);
		// Two cards a person stood on each other are theirs to part.
		const crowded = others.some((other) => {
			const box = boxOf(other);
			const [mine, theirs] = [oldBoxes.get(node.id), oldBoxes.get(other.id)];
			return box !== null && boxesMeet(card, box) && !(mine && theirs && old.get(other.id)?.group === old.get(node.id)?.group && boxesMeet(mine, theirs));
		});
		const settled = node.group === undefined ? [] : stepsIn(node.group, moved);
		if (crowded || (node.group !== undefined && settled.length > 0 && reaches(node.group, [...settled, card], settled))) places.delete(node.id);
	}
	for (const [group, inside] of steps) {
		const joined = inside.filter((step) => moved.has(step.id) && places.has(step.id));
		if (joined.length > 0 && reaches(group, stepsIn(group), stepsIn(group, moved))) for (const step of joined) places.delete(step.id);
	}

	/** Where the tidy-up rule would have it, next to the card it is joined to that is nearest there. */
	const wantedOf = (node: WorkflowNode): Point => {
		const own = autoBoxes.get(node.id)!;
		const standingNow = definition.nodes.flatMap((other) => {
			const box = other.group === node.group && other.id !== node.id ? boxOf(other) : null;
			return box ? [{ id: other.id, box, was: autoBoxes.get(other.id)! }] : [];
		});
		const joined = standingNow.filter((other) => joins(node.id, other.id));
		const sameGraph = standingNow.filter((other) => cleanup.has(other.id) === cleanup.has(node.id));
		if (joined.length === 0 && sameGraph.length === 0 && cleanup.has(node.id)) {
			// The first card of a clean-up that was not there: to the right of everything, as the rule has it.
			return { x: Math.max(...standingNow.map(({ box }) => box.x + box.width)) + COLUMN_GAP * 2, y: Math.min(...standingNow.map(({ box }) => box.y)) };
		}
		const [first, ...rest] = joined.length > 0 ? joined : sameGraph.length > 0 ? sameGraph : standingNow;
		if (!first) return { x: own.x, y: own.y };
		// Of two as near, the one that leads to it: a step put between two others then goes where the second stands, and beside it.
		const far = (other: { id: string; was: Rect }): number => Math.abs(other.was.x - own.x) + Math.abs(other.was.y - own.y) + (leads(other.id, node.id) ? 0 : 1);
		const near = rest.reduce((best, other) => (far(other) < far(best) ? other : best), first);
		return standing(own, near.was, near.box);
	};

	/** The next node to place: one joined to a card that stands, from the top down, the clean-up last. */
	const order = [...definition.nodes].sort((left, right) => {
		const [a, b] = [autoBoxes.get(left.id)!, autoBoxes.get(right.id)!];
		return Number(cleanup.has(left.id)) - Number(cleanup.has(right.id)) || a.y - b.y || a.x - b.x;
	});
	const placeAll = (level: readonly WorkflowNode[], put: (node: WorkflowNode) => void): void => {
		for (let waiting = level.filter((node) => boxOf(node) === null); waiting.length > 0; ) {
			const graph = waiting.filter((node) => cleanup.has(node.id) === cleanup.has(waiting[0]!.id));
			const next = graph.find((node) => level.some((other) => joins(node.id, other.id) && boxOf(other) !== null)) ?? graph[0]!;
			put(next);
			waiting = waiting.filter((node) => node !== next);
		}
	};

	// The steps of the groups that stand, first: a frame can grow in fewer places than a card has to stand in.
	for (const group of order) {
		if (group.type !== REPEAT_TYPE || boxOf(group) === null) continue;
		placeAll(order.filter((node) => node.group === group.id), (step) => {
			const wanted = wantedOf(step);
			const size = { width: NODE_WIDTH, height: NODE_HEIGHT };
			const inside = stepsIn(group.id);
			places.set(step.id, freePlace(size, wanted, inside, { steps: inside, outside: boxesIn(undefined, group.id) }) ?? freePlace(size, wanted, inside) ?? wanted);
		});
	}
	placeAll(order.filter((node) => node.group === undefined), (node) => {
		const own = autoBoxes.get(node.id)!;
		const was = node.type === REPEAT_TYPE ? oldBoxes.get(node.id) : undefined;
		const wanted = was ? { x: was.x, y: was.y } : wantedOf(node);
		const taken = boxesIn(undefined);
		// A group that was there stays where its frame was, as close to the rest as that is.
		const stays = was !== undefined && !taken.some((box) => boxesMeet({ ...own, ...wanted }, box));
		const at = stays ? wanted : (freePlace(own, wanted, taken) ?? wanted);
		if (node.type !== REPEAT_TYPE) places.set(node.id, at);
		// A frame none of whose steps stand: they go where it goes, arranged as the rule arranges them.
		for (const step of steps.get(node.id) ?? []) {
			const card = autoBoxes.get(step.id)!;
			places.set(step.id, { x: at.x + card.x - own.x, y: at.y + card.y - own.y });
		}
	});
	for (const node of definition.nodes) {
		if (node.type !== REPEAT_TYPE) continue;
		const frame = boxOf(node)!;
		places.set(node.id, old.get(node.id)?.position ?? { x: frame.x, y: frame.y });
	}
	return places;
}
