/**
 * A person changing the rest of a run while it runs: a step's settings, a step taken
 * out, a step put in before or after another.
 *
 * ⚠ AN EDIT IS THE RUN'S OWN, NEVER A NEW VERSION. A run is pinned to the version it
 * started from; what a person changes here is that run's copy of the definition, and the
 * workflow — and every other run of it — stays as it was saved.
 *
 * ⚠ ONLY WHAT HAS NOT STARTED CAN CHANGE. A step the engine has taken may already have
 * typed into a session or run a command; changing its settings afterwards would make the
 * record say it did something it did not. The caller says which nodes have started, from
 * the run's steps (`stepHasStarted`), and the engine makes the edit and a step's start
 * exclude each other with the run's revision.
 *
 * Every result goes through `parseWorkflow`, so an edit can never leave a run with a
 * definition the editor would refuse to save — a template naming the step just deleted,
 * an orphan, a cycle.
 */
import { judgeLines, judgeTurns, linesLeft } from './workflow-judge-lines.js';
import { isTriggerType, parseWorkflow, type WorkflowDefinition, type WorkflowEdge, type WorkflowIssue, type WorkflowNode } from './workflow-definition.js';

/** A step's settings as a person sends them: everything but its id, type and place. */
export interface RunEditNode {
	type?: string;
	name?: string;
	config: Record<string, unknown>;
	timeoutMs?: number;
	retry?: NonNullable<WorkflowNode['retry']>;
	onError?: 'stop' | 'continue';
}

export type RunEdit =
	| { action: 'update'; nodeId: string; node: RunEditNode }
	| { action: 'delete'; nodeId: string }
	| { action: 'insert'; nodeId: string; position: 'before' | 'after'; node: RunEditNode & { type: string } };

export type RunEditRefusal = 'NODE_NOT_FOUND' | 'NODE_STARTED' | 'NODE_IS_TRIGGER' | 'NODE_BRANCHES' | 'NODE_TYPE_CHANGED' | 'NODE_TYPE_INVALID' | 'WORKFLOW_INVALID';

export type RunEditResult =
	| {
			ok: true;
			definition: WorkflowDefinition;
			/** The node the edit made or changed; for a delete, the one taken out. */
			nodeId: string;
			/** Which settings changed (`config.text`, `timeoutMs`), never their values. */
			fields: string[];
	  }
	| { ok: false; code: RunEditRefusal; message: string; issues?: WorkflowIssue[] };

/** How far an inserted step pushes the steps after it down the canvas. */
export const RUN_EDIT_SHIFT = 100;

/**
 * Whether a run's step has started: anything but a row the engine made and has not yet
 * taken. A step put back in line after it ran once (`attempt > 0`) or held for a slot
 * (`startedAt` set) has started.
 */
export function stepHasStarted(step: { status: string; startedAt: string | Date | null; attempt: number }): boolean {
	return !(step.status === 'queued' && step.startedAt === null && step.attempt === 0);
}

const OWN_FIELDS = ['name', 'timeoutMs', 'retry', 'onError'] as const;

function same(left: unknown, right: unknown): boolean {
	return JSON.stringify(left) === JSON.stringify(right);
}

/** The settings that differ between two versions of a node, by name. */
export function changedFields(before: WorkflowNode, after: WorkflowNode): string[] {
	const keys = new Set([...Object.keys(before.config), ...Object.keys(after.config)]);
	const fields = [...keys].filter((key) => !same(before.config[key], after.config[key])).map((key) => `config.${key}`);
	for (const key of OWN_FIELDS) if (!same(before[key], after[key])) fields.push(key);
	return fields.sort();
}

function stemOf(type: string): string {
	const last = type.split('.').at(-1) ?? 'step';
	return /^[A-Za-z]/.test(last) ? last : 'step';
}

function uniqueId(base: string, taken: ReadonlySet<string>): string {
	if (!taken.has(base)) return base;
	for (let n = 2; ; n++) {
		const candidate = `${base}-${n}`;
		if (!taken.has(candidate)) return candidate;
	}
}

function nextEdgeId(edges: readonly WorkflowEdge[]): () => string {
	const taken = new Set(edges.map((edge) => edge.id));
	return () => {
		const id = uniqueId('e-run', taken);
		taken.add(id);
		return id;
	};
}

/** Edges without a repeat of the same source, target and condition. */
function distinct(edges: WorkflowEdge[]): WorkflowEdge[] {
	const seen = new Set<string>();
	return edges.filter((edge) => {
		const key = `${edge.from}\u0000${edge.to}\u0000${edge.when}`;
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

/** Every node reachable from `nodeId`, itself included when `self`. */
function descendants(definition: Pick<WorkflowDefinition, 'edges'>, nodeId: string, self: boolean): Set<string> {
	const seen = new Set<string>(self ? [nodeId] : []);
	const stack = definition.edges.filter((edge) => edge.from === nodeId).map((edge) => edge.to);
	while (stack.length > 0) {
		const next = stack.pop();
		if (next === undefined || seen.has(next)) continue;
		seen.add(next);
		for (const edge of definition.edges) if (edge.from === next) stack.push(edge.to);
	}
	return seen;
}

/** A step inside a repeat group asking for another pass: an edge from the group's step to the group's own node. */
function isAgain(definition: Pick<WorkflowDefinition, 'nodes'>, edge: WorkflowEdge): boolean {
	const from = definition.nodes.find((node) => node.id === edge.from);
	return from?.group !== undefined && from.group === edge.to;
}

function shifted(nodes: readonly WorkflowNode[], ids: ReadonlySet<string>): WorkflowNode[] {
	return nodes.map((node) => (ids.has(node.id) ? { ...node, position: { x: node.position.x, y: node.position.y + RUN_EDIT_SHIFT } } : node));
}

/**
 * The fields of a step an edit may set. Everything else a step has (its group, and any field a later
 * version adds) is carried over from the step it replaces, or, for a new step, from the step next
 * to it; `RUN_EDIT_KEPT` names the ones that are not a person's to change.
 */
export const RUN_EDIT_CHANGEABLE = ['name', 'config', 'timeoutMs', 'retry', 'onError'] as const;
/** What an edit never changes: a step's id, type and place, and the repeat group it runs in. */
export const RUN_EDIT_KEPT = ['id', 'type', 'position', 'group'] as const;

/**
 * A step made from `base` with the settings a person gave: what the edit may change is taken from
 * `given` (what it leaves out is gone), everything else stays as `base` has it.
 */
function nodeFrom(base: WorkflowNode, given: RunEditNode): WorkflowNode {
	const kept: Record<string, unknown> = { ...base };
	for (const key of RUN_EDIT_CHANGEABLE) delete kept[key];
	return {
		...(kept as unknown as WorkflowNode),
		...(given.name !== undefined && given.name.trim().length > 0 ? { name: given.name } : {}),
		config: given.config,
		...(given.timeoutMs !== undefined ? { timeoutMs: given.timeoutMs } : {}),
		...(given.retry !== undefined ? { retry: given.retry } : {}),
		...(given.onError !== undefined ? { onError: given.onError } : {}),
	};
}

/**
 * A new step put next to `neighbour`: its own id, type and place, and the repeat group the
 * neighbour is in (none when the neighbour is a group's own node, or outside every group).
 */
function newNode(id: string, type: string, position: WorkflowNode['position'], neighbour: WorkflowNode, given: RunEditNode): WorkflowNode {
	const blank: WorkflowNode = { id, type, config: {}, position, ...(neighbour.group !== undefined ? { group: neighbour.group } : {}) };
	return nodeFrom(blank, given);
}

/**
 * A run's definition with `node` in place of the step of its id, and the lines of a judge that now chooses from something else (`judgeLines`).
 * What the run's page shows of a change before it is sent: the same as what `applyRunEdit` would check.
 */
export function runEditUpdate(definition: WorkflowDefinition, node: WorkflowNode, started: ReadonlySet<string>): WorkflowDefinition {
	const before = definition.nodes.find((candidate) => candidate.id === node.id);
	if (!before) return definition;
	return {
		...definition,
		nodes: definition.nodes.map((candidate) => (candidate.id === node.id ? node : candidate)),
		edges: judgeLines(definition.edges, before, node, started, nextEdgeId(definition.edges)),
	};
}

/**
 * Applies one edit to a run's definition.
 *
 * - `update` replaces a step's settings; its type, id and place stay. A judge that changes over between answers written by hand
 *   and the hosts of a look takes its lines with it, or the edit is refused with the lines that are left.
 * - `delete` takes a step out and joins what led to it to what it led to, each incoming
 *   edge keeping its condition.
 * - `insert` puts a new step on the edges into (`before`) or out of (`after`) a step.
 *
 * ⚠ A STEP THAT BRANCHES IS NOT JOINED ACROSS. Taking out, or inserting after, a step
 * whose way on depends on its outcome (a `failure` edge, a condition's `true`/`false`, an
 * approval's options) would have to choose which branch the joined edge means; the edit
 * is refused instead of guessing.
 */
export function applyRunEdit(definition: WorkflowDefinition, edit: RunEdit, started: ReadonlySet<string>): RunEditResult {
	const target = definition.nodes.find((node) => node.id === edit.nodeId);
	if (!target) return { ok: false, code: 'NODE_NOT_FOUND', message: `No step ${edit.nodeId} in this run` };
	if (isTriggerType(target.type)) return { ok: false, code: 'NODE_IS_TRIGGER', message: 'The trigger is not a step that can change' };
	// The steps after a step that has not started have not started either: nothing waits on a step still ahead.
	if (started.has(target.id)) return { ok: false, code: 'NODE_STARTED', message: `${target.id} has started and can no longer change` };

	const outgoing = definition.edges.filter((edge) => edge.from === target.id);
	const incoming = definition.edges.filter((edge) => edge.to === target.id);
	let next: WorkflowDefinition;
	let nodeId = target.id;
	let fields: string[] = [];

	switch (edit.action) {
		case 'update': {
			if (edit.node.type !== undefined && edit.node.type !== target.type) {
				return { ok: false, code: 'NODE_TYPE_CHANGED', message: 'A step keeps its type; delete it and insert another instead' };
			}
			const node = nodeFrom(target, edit.node);
			fields = changedFields(target, node);
			next = runEditUpdate(definition, node, started);
			break;
		}
		case 'delete': {
			if (outgoing.some((edge) => edge.when !== 'success')) {
				return { ok: false, code: 'NODE_BRANCHES', message: `${target.id} branches on its outcome; change the steps around it in the workflow instead` };
			}
			const newEdge = nextEdgeId(definition.edges);
			// A mark on an edge into the deleted step stays on the first joined edge leaving that source (a node has at most one).
			const joined = incoming.flatMap((into) => outgoing.map((out, index) => ({ id: newEdge(), from: into.from, to: out.to, when: into.when, ...(into.main && index === 0 ? { main: true as const } : {}) })));
			const kept = definition.edges.filter((edge) => edge.from !== target.id && edge.to !== target.id);
			next = {
				...definition,
				nodes: definition.nodes.filter((node) => node.id !== target.id),
				edges: distinct([...kept, ...joined]),
			};
			break;
		}
		case 'insert': {
			if (isTriggerType(edit.node.type)) return { ok: false, code: 'NODE_TYPE_INVALID', message: 'A run has one trigger' };
			if (edit.position === 'after' && outgoing.some((edge) => edge.when !== 'success')) {
				return { ok: false, code: 'NODE_BRANCHES', message: `${target.id} branches on its outcome; insert before the step that follows instead` };
			}
			nodeId = uniqueId(stemOf(edit.node.type), new Set(definition.nodes.map((node) => node.id)));
			const newEdge = nextEdgeId(definition.edges);
			if (edit.position === 'before') {
				const node = newNode(nodeId, edit.node.type, target.position, target, edit.node);
				next = {
					...definition,
					nodes: [...shifted(definition.nodes, descendants(definition, target.id, true)), node],
					// ⚠ A group's "again" edges (from a step inside it to the group's own node) are not a way in from outside: they stay.
					edges: [...definition.edges.map((edge) => (edge.to === target.id && !isAgain(definition, edge) ? { ...edge, to: nodeId } : edge)), { id: newEdge(), from: nodeId, to: target.id, when: 'success' }],
				};
			} else {
				const position = { x: target.position.x, y: target.position.y + RUN_EDIT_SHIFT };
				const node = newNode(nodeId, edit.node.type, position, target, edit.node);
				next = {
					...definition,
					nodes: [...shifted(definition.nodes, descendants(definition, target.id, false)), node],
					edges: [...definition.edges.map((edge) => (edge.from === target.id ? { ...edge, from: nodeId } : edge)), { id: newEdge(), from: target.id, to: nodeId, when: 'success' }],
				};
			}
			fields = changedFields(newNode(nodeId, edit.node.type, target.position, target, { config: {} }), newNode(nodeId, edit.node.type, target.position, target, edit.node));
			break;
		}
	}

	const parsed = parseWorkflow(next, { expanded: true });
	if (!parsed.ok) {
		const turned = edit.action === 'update' ? next.nodes.find((node) => node.id === target.id && judgeTurns(target, node)) : undefined;
		const message = (turned && linesLeft(next, turned, parsed.issues)) ?? 'The run would have problems; see details';
		return { ok: false, code: 'WORKFLOW_INVALID', message, issues: parsed.issues };
	}
	return { ok: true, definition: parsed.definition, nodeId, fields };
}
