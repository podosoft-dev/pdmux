/**
 * A call is an authoring convenience. Compile it away before checking permissions,
 * routing or running anything. Keep the drawing separately for the next edit.
 */
import {
	CLEANUP_ENTRY_TYPE, WORKFLOW_LIMITS, WORKFLOW_NODE_TYPES, WORKFLOW_SCHEMA, edgeConditions, effectiveEdges,
	type WorkflowDefinition, type WorkflowEdge, type WorkflowIssue, type WorkflowNode, type WorkflowParseResult,
} from './workflow-definition.js';
import { layoutPositions } from './workflow-layout.js';
import { placeNewNodes } from './workflow-layout-kept.js';
import { templatePaths } from './workflow-template.js';
import { cutText } from './workflow-task.js';

export interface WorkflowBlock {
	id: string;
	name?: string;
	inputs: string[];
	entry: string;
	nodes: WorkflowNode[];
	edges: WorkflowEdge[];
	exits: { from: string; when: string; result: string }[];
	/** Public name to a local path, e.g. code → nodes.test.output.exitCode. */
	outputs?: Record<string, string>;
}

export const EXPANDED_WORKFLOW_LIMITS = { nodes: 300, edges: 600 } as const;
type RecordValue = Record<string, unknown>;
type Call = { node: WorkflowNode; block: WorkflowBlock; inputs: Record<string, string>; session?: string };
type Options = { placed?: readonly WorkflowNode[]; placedBlocks?: readonly WorkflowBlock[]; stored?: boolean };
type Parser = (value: unknown, options: Options & { expanded: true }) => WorkflowParseResult;
type CheckNode = (node: WorkflowNode, path: string) => WorkflowIssue | undefined;
type CheckBlock = (block: WorkflowBlock) => WorkflowIssue | undefined;
const id = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const shortId = (key: string) => id.test(key) && key.length <= 31 && !key.includes('__');
const name = (key: unknown): key is string => typeof key === 'string' && id.test(key) && key.length <= 32;
const record = (v: unknown): v is RecordValue => typeof v === 'object' && v !== null && !Array.isArray(v);

class BlockError extends Error {
	constructor(readonly issue: WorkflowIssue) { super(issue.message); }
}

function check(ok: unknown, path: string, message: string, code = 'BLOCK_INVALID'): asserts ok {
	if (!ok) throw new BlockError({ path, code, message });
}

function fields(raw: unknown, keys: string[], path: string): asserts raw is RecordValue {
	check(record(raw), path, 'Expected an object');
	for (const key of Object.keys(raw)) check(keys.includes(key), path + '.' + key, 'Unknown field ' + key, 'UNKNOWN_FIELD');
}

function readGraph(raw: RecordValue, path: string, local: boolean): Pick<WorkflowDefinition, 'nodes' | 'edges'> {
	const list = raw.nodes;
	const lines = raw.edges === undefined ? [] : raw.edges;
	check(Array.isArray(list) && list.length > 0 && list.length <= WORKFLOW_LIMITS.nodes, path + 'nodes', 'Expected 1 to 200 steps');
	check(Array.isArray(lines) && lines.length <= WORKFLOW_LIMITS.edges, path + 'edges', 'Expected at most 400 edges');
	const ids = new Set<string>();
	const nodes = list.map((n: unknown, i): WorkflowNode => {
		const at = path + 'nodes[' + i + ']';
		check(record(n) && typeof n.id === 'string' && id.test(n.id) && typeof n.type === 'string', at, 'A step needs a valid id and type');
		const call = n.type === 'block.call';
		check(!local || !call, at, 'A block cannot call another block');
		check(!ids.has(n.id), at, 'Duplicate step ' + n.id, 'DUPLICATE_ID');
		ids.add(n.id);
		if (call || local) check(shortId(n.id), at, 'Call and inner step ids use at most 31 characters and no double underscore');
		const keys = ['id', 'type', 'name', 'config', 'position', 'group'];
		fields(n, call ? keys : [...keys, 'onError', 'retry', 'timeoutMs'], at);
		check(n.name === undefined || (typeof n.name === 'string' && n.name.length <= 120), at, 'Invalid step name');
		check(n.group === undefined || typeof n.group === 'string', at, 'Invalid repeat group');
		check(n.config === undefined || record(n.config), at, 'Expected a step configuration');
		if (!call) {
			check(Object.hasOwn(WORKFLOW_NODE_TYPES, n.type), at, 'Unknown step ' + n.type);
			check(!local || (!WORKFLOW_NODE_TYPES[n.type]?.trigger && n.type !== CLEANUP_ENTRY_TYPE), at, 'A block has no trigger or clean-up');
		}
		if (n.position !== undefined) {
			fields(n.position, ['x', 'y'], at + '.position');
			check(Number.isFinite(n.position.x) && Number.isFinite(n.position.y), at, 'Invalid position');
		}
		return { ...n, config: n.config ?? {}, position: n.position ?? { x: 0, y: 0 } } as WorkflowNode;
	});
	const edgeIds = new Set<string>();
	const edges = lines.map((e: unknown, i): WorkflowEdge => {
		const at = path + 'edges[' + i + ']';
		fields(e, ['id', 'from', 'to', 'when', 'main'], at);
		check(typeof e.id === 'string' && id.test(e.id) && !edgeIds.has(e.id), at, 'Invalid or duplicate edge id');
		edgeIds.add(e.id);
		check(typeof e.from === 'string' && ids.has(e.from) && typeof e.to === 'string' && ids.has(e.to), at, 'Edges stay in their own graph');
		check(typeof e.when === 'string' && (e.main === undefined || e.main === true), at, 'Invalid edge');
		return e as unknown as WorkflowEdge;
	});
	return { nodes, edges };
}

function place(graph: Pick<WorkflowDefinition, 'nodes' | 'edges'>, raw: RecordValue, auto: boolean, kept: readonly WorkflowNode[] = []): void {
	const missing = (raw.nodes as RecordValue[]).filter((n) => n.position === undefined).length;
	if (!auto && !missing) return;
	check(auto || missing === graph.nodes.length, 'nodes', 'Give every step a position, or none', 'POSITION_MISSING');
	const drawing: WorkflowDefinition = { schema: WORKFLOW_SCHEMA, name: '', inputs: [], ...graph };
	const positions = auto ? layoutPositions(drawing) : placeNewNodes(drawing, kept);
	for (const n of graph.nodes) n.position = positions.get(n.id) ?? n.position;
}

function readBlock(raw: unknown, index: number, options: Options): WorkflowBlock {
	const at = 'blocks[' + index + ']';
	fields(raw, ['id', 'name', 'inputs', 'entry', 'nodes', 'edges', 'exits', 'outputs'], at);
	check(name(raw.id), at, 'A block needs a valid id');
	check(raw.name === undefined || (typeof raw.name === 'string' && raw.name.length <= 120), at, 'Invalid block name');
	check(Array.isArray(raw.inputs) && raw.inputs.length <= 32 && raw.inputs.every(name) && new Set(raw.inputs).size === raw.inputs.length, at, 'Expected distinct input names');
	const graph = readGraph(raw, at + '.', true);
	const byId = new Map(graph.nodes.map((n) => [n.id, n]));
	check(typeof raw.entry === 'string' && byId.has(raw.entry), at, 'Name the entry step');
	const taken = new Set(graph.edges.map((e) => e.from + ':' + e.when));
	check(Array.isArray(raw.exits) && raw.exits.length > 0 && raw.exits.length <= 400, at, 'Declare the exits of the block');
	const exits = raw.exits.map((exit: unknown) => {
		fields(exit, ['from', 'when', 'result'], at + '.exits');
		const { from, when, result = 'done' } = exit;
		const step = typeof from === 'string' ? byId.get(from) : undefined;
		check(step && typeof when === 'string' && edgeConditions(step, graph).includes(when) && when !== 'failure', at, 'An exit needs a step and a non-failure branch');
		check(name(result) && !['failure', 'success'].includes(result), at, 'Name a result, e.g. done');
		const key = step.id + ':' + when;
		check(!taken.has(key), at, 'A branch cannot lead inside and outside the block, or exit twice');
		taken.add(key);
		return { from: step.id, when, result };
	});
	if (raw.outputs !== undefined) {
		check(record(raw.outputs) && Object.keys(raw.outputs).length <= 32, at, 'Expected named outputs');
		for (const [key, path] of Object.entries(raw.outputs)) {
			check(name(key) && typeof path === 'string' && path.length <= 1024 && /^nodes\.[\w-]+\.output(?:\.[\w-]+)+$/.test(path)
				&& byId.has(path.split('.')[1] ?? '') && templatePaths('{{ ' + path + ' }}').ok, at, 'An output names a local step output');
		}
	}
	place(graph, raw, false, options.placedBlocks?.find((b) => b.id === raw.id)?.nodes);
	return { ...raw, ...graph, exits } as WorkflowBlock;
}

function readCall(node: WorkflowNode, blocks: Map<string, WorkflowBlock>, outer: Map<string, WorkflowNode>): Call {
	const { config, id } = node;
	fields(config, ['block', 'inputs', 'session'], id);
	const block = typeof config.block === 'string' && blocks.get(config.block);
	check(block, id, 'Choose a block in this definition', 'BLOCK_UNKNOWN');
	const inputs = config.inputs === undefined ? {} : config.inputs;
	fields(inputs, block.inputs, id + '.inputs');
	for (const key of block.inputs) {
		const text = inputs[key];
		check(Object.hasOwn(inputs, key) && typeof text === 'string' && templatePaths(text).ok, id, 'Provide a text value or template for ' + key, 'BLOCK_INPUT');
	}
	const { session } = config;
	check(session === undefined || (typeof session === 'string' && outer.get(session)?.type === 'session.pick'), id, 'Choose a session of this workflow');
	return { node, block, inputs: inputs as Record<string, string>, ...(session ? { session } : {}) };
}

export const workflowBlockStepId = (callId: string, innerId: string): string => callId + '__' + innerId;
const scoped = (call: Call, local: string) => workflowBlockStepId(call.node.id, local);
/** The settings of a step of `type` that hold another step's id: every field of that kind, and three whose own kind asks for more. */
const refsOf = (type: string): string[] => {
	const fields = WORKFLOW_NODE_TYPES[type]?.fields ?? {};
	return Object.keys(fields).filter((name) => fields[name]?.kind === 'nodeRef' || ['session', 'resume', 'since'].includes(name));
};
/** Scan once, just as the template reader does. Even a string full of unmatched
 * opening braces takes linear time. Replacement text is never scanned again here. */
function mapTokens(text: string, replace: (raw: string, path: string) => string): string {
	let at = 0;
	let out = '';
	while (at < text.length) {
		const start = text.indexOf('{{', at);
		if (start < 0) break;
		const end = text.indexOf('}}', start + 2);
		if (end < 0) break;
		out += text.slice(at, start) + replace(text.slice(start, end + 2), text.slice(start + 2, end));
		at = end + 2;
	}
	return out + text.slice(at);
}

function collectTokens(value: string, into: string[]): void {
	mapTokens(value, (match) => {
		into.push(match);
		return '';
	});
}

/** Rewrite paths only in definition text, never in a rendered value. Keep a single
 * budget across calls: many copies of one long argument must not exhaust the server. */
function rewriter(outer: Map<string, WorkflowNode>, calls: Map<string, Call>) {
	let remaining = 4 * 1024 * 1024;
	function charge(text: string): string {
		remaining -= text.length;
		check(remaining >= 0, 'blocks', 'Expanded configuration is too large', 'BLOCK_SIZE');
		return text;
	}
	function outside(raw: string, path: string): string {
		const [root, key = '', kind, field = '', ...rest] = path.trim().split('.');
		if (root !== 'nodes' && root !== 'repeat') return raw;
		check(outer.has(key), 'nodes', 'Use a public block output, not an inner step', 'BLOCK_SCOPE');
		const call = calls.get(key);
		if (!call) return raw;
		const outputs = call.block.outputs;
		check(root === 'nodes' && kind === 'output' && outputs && Object.hasOwn(outputs, field), key, 'The block has no such public output', 'BLOCK_OUTPUT');
		const value = outputs[field]!;
		return charge('{{ nodes.' + scoped(call, value.slice(6)) + (rest.length ? '.' + rest.join('.') : '') + ' }}');
	}

	// A binding may be unused today and become active when its block is edited.
	for (const call of calls.values()) {
		for (const text of Object.values(call.inputs)) mapTokens(charge(text), outside);
	}

	function config(node: WorkflowNode, call?: Call): RecordValue {
		const { id } = node;
		const local = new Set(call?.block.nodes.map((n) => n.id) ?? []);
		function inside(raw: string, path: string): string {
			if (!call) return outside(raw, path);
			const [root, key = '', ...tail] = path.trim().split('.');
			if (root === 'subject' || root === 'run') return raw;
			if (root === 'block') {
				check(tail.length === 0 && Object.hasOwn(call.inputs, key), id, 'Unknown block input ' + key, 'BLOCK_INPUT');
				return mapTokens(charge(call.inputs[key]!), outside);
			}
			check((root === 'nodes' || root === 'repeat') && local.has(key), id, 'Pass outside values through declared block inputs', 'BLOCK_SCOPE');
			return '{{ ' + [root, scoped(call, key), ...tail].join('.') + ' }}';
		}
		function walk(value: unknown, depth: number): unknown {
			check(depth <= 64, id, 'A configuration is too deeply nested');
			if (typeof value === 'string') {
				if (!call || !value.includes('{{')) return mapTokens(charge(value), inside);
				// An argument next to a literal brace must not assemble a new path.
				const expected: string[] = [];
				const joined = mapTokens(charge(value), (match, path) => {
					const piece = inside(match, path);
					collectTokens(piece, expected);
					return piece;
				});
				const actual: string[] = [];
				collectTokens(joined, actual);
				check(actual.length === expected.length && actual.every((part, i) => part === expected[i]), id, 'Arguments cannot assemble a new template', 'BLOCK_SCOPE');
				return joined;
			}
			if (Array.isArray(value)) return value.map((v) => walk(v, depth + 1));
			if (record(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, depth + 1)]));
			return value;
		}
		const result = walk(node.config, 0) as RecordValue;
		for (const field of refsOf(node.type)) {
			const ref = result[field];
			if (typeof ref !== 'string') continue;
			if (call) {
				check(local.has(ref), id, 'A step reference must be local to the block', 'BLOCK_SCOPE');
				result[field] = scoped(call, ref);
			} else check(outer.has(ref), id, 'An inner step is private to the block', 'BLOCK_SCOPE');
		}
		if (call?.session && WORKFLOW_NODE_TYPES[node.type]?.fields.session && result.session === undefined &&
			result.hostId === undefined && result.resume === undefined && (node.type !== 'issue.get' || result.save !== undefined)) {
			result.session = call.session;
		}
		return result;
	}
	return config;
}

/** Failure is public only at steps that have no handler of their own. */
function exitsOf(block: WorkflowBlock, branch: string): { from: string; when: string }[] {
	if (branch !== 'failure') return block.exits.filter((e) => e.result === (branch === 'success' ? 'done' : branch));
	const handled = new Set(block.edges.filter((e) => e.when === 'failure').map((e) => e.from));
	return block.nodes.filter((n) => !n.group && !handled.has(n.id) && n.onError !== 'continue' && edgeConditions(n).includes('failure'))
		.map((n) => ({ from: n.id, when: 'failure' }));
}

// The engine lets a repeat take over unhandled branches from its steps, including
// through defaults. It must not discover an inner branch the call did not expose.
function checkRepeatRoutes(definition: WorkflowDefinition, calls: Map<string, Call>, outer: Map<string, WorkflowNode>): void {
	const grouped = [...calls.values()].filter(({ node }) => node.group !== undefined);
	if (!grouped.length) return;
	const routes = effectiveEdges(definition);
	const handled = new Set(routes.map((e) => e.from + ':' + e.when));
	for (const call of grouped) {
		const group = outer.get(call.node.group!)!;
		const own = new Set(edgeConditions(group));
		for (const edge of routes) {
			if (edge.from !== group.id || own.has(edge.when)) continue;
			for (const inner of call.block.nodes) {
				if (!edgeConditions(inner).includes(edge.when)) continue;
				check(handled.has(scoped(call, inner.id) + ':' + edge.when), group.id,
					'Connect the exit on the block call before leaving the repeat group', 'EDGE_BAD_CONDITION');
			}
		}
	}
}

function expand(raw: RecordValue, options: Options, parse: Parser, checkNode: CheckNode, checkBlock: CheckBlock): WorkflowParseResult {
	check(Array.isArray(raw.blocks) && raw.blocks.length <= WORKFLOW_LIMITS.nodes, 'blocks', 'Expected a list of local blocks');
	const graph = readGraph(raw, '', false);
	const blocks = new Map<string, WorkflowBlock>();
	let authoredNodes = graph.nodes.length;
	let authoredEdges = graph.edges.length;
	for (let i = 0; i < raw.blocks.length; i++) {
		const b = readBlock(raw.blocks[i], i, options);
		check(!blocks.has(b.id), 'blocks', 'Duplicate block ' + b.id, 'DUPLICATE_ID');
		blocks.set(b.id, b);
		authoredNodes += b.nodes.length;
		authoredEdges += b.edges.length + b.exits.length;
		check(authoredNodes <= WORKFLOW_LIMITS.nodes && authoredEdges <= WORKFLOW_LIMITS.edges, 'blocks', 'The drawing exceeds 200 steps or 400 edges');
	}
	const outer = new Map(graph.nodes.map((n) => [n.id, n]));
	const calls = new Map<string, Call>();
	let count = graph.nodes.length;
	let lines = 0;
	for (const n of graph.nodes) {
		if (n.group !== undefined) check(outer.get(n.group)?.type === 'repeat', n.id, 'Invalid repeat group');
		if (n.type !== 'block.call') continue;
		const call = readCall(n, blocks, outer);
		calls.set(n.id, call);
		count += call.block.nodes.length - 1;
		lines += call.block.edges.length;
	}
	check(count <= EXPANDED_WORKFLOW_LIMITS.nodes, 'nodes', 'At most 300 steps after expansion', 'TOO_MANY_NODES');
	const routes = graph.edges.map((e) => {
		const call = calls.get(e.from);
		const exits = call ? exitsOf(call.block, e.when) : [e];
		check(exits.length, e.id, 'No such exit from the block', 'EDGE_BAD_CONDITION');
		lines += exits.length;
		check(lines <= EXPANDED_WORKFLOW_LIMITS.edges, 'edges', 'At most 600 edges after expansion', 'TOO_MANY_EDGES');
		return { e, call, exits };
	});
	check(lines <= EXPANDED_WORKFLOW_LIMITS.edges, 'edges', 'At most 600 edges after expansion', 'TOO_MANY_EDGES');

	const rewrite = rewriter(outer, calls);
	const target = (key: string) => {
		const call = calls.get(key);
		check(outer.has(key), 'defaults', 'Name a step or a call in the workflow');
		return call ? scoped(call, call.block.entry) : key;
	};
	// Check an unused block too, without needing the session, subject or approval of
	// a particular call. The contextual checks run on every real call below.
	for (const block of blocks.values()) {
		const dummy: Call = { block, node: block.nodes[0]!, inputs: Object.fromEntries(block.inputs.map((k) => [k, 'value'])) };
		for (const node of block.nodes) {
			if (node.group) check(block.nodes.some((n) => n.id === node.group && n.type === 'repeat'), node.id, 'Invalid local repeat group');
			const issue = checkNode({ ...node, config: rewrite(node, dummy) }, 'blocks.' + block.id);
			if (issue) throw new BlockError(issue);
		}
		const problem = checkBlock(block);
		if (problem) throw new BlockError(problem);
	}
	place(graph, raw, raw.layout === 'auto', options.placed);
	const nodes: WorkflowNode[] = [];
	const edges: WorkflowEdge[] = [];
	for (const n of graph.nodes) {
		const call = calls.get(n.id);
		if (!call) {
			nodes.push({ ...n, config: rewrite(n) });
			continue;
		}
		for (const inner of call.block.nodes) {
			const group = inner.group ? scoped(call, inner.group) : n.group;
			const title = (n.name || call.block.name || n.id) + ' › ' + (inner.name || inner.id);
			// A name allows 120 UTF-16 units. Count whole characters up to that boundary.
			let length = 0;
			let units = 0;
			for (const point of title) {
				units += point.length;
				if (units > 120) break;
				length++;
			}
			nodes.push({ ...inner, id: scoped(call, inner.id), name: cutText(title, length), config: rewrite(inner, call), ...(group ? { group } : {}) });
		}
		for (const e of call.block.edges) edges.push({ ...e, id: 'blockEdge' + edges.length, from: scoped(call, e.from), to: scoped(call, e.to) });
	}
	for (const { e, call, exits } of routes) {
		for (const exit of exits) {
			edges.push({ ...e, id: 'line' + edges.length, from: call ? scoped(call, exit.from) : e.from, when: exit.when, to: target(e.to) });
		}
	}

	const { blocks: _blocks, defaults, ...rest } = raw;
	// Defaults may enter a call, never one of its private steps.
	function redirect(value: unknown): unknown {
		if (!record(value)) return value;
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, typeof v === 'string' ? target(v) : v]));
	}
	const routed = record(defaults) ? {
		...defaults,
		...(defaults.any !== undefined ? { any: redirect(defaults.any) } : {}),
		...(record(defaults.kinds) ? { kinds: Object.fromEntries(Object.entries(defaults.kinds).map(([k, v]) => [k, redirect(v)])) } : {}),
	} : defaults;
	const parsed = parse({ ...rest, defaults: routed, nodes, edges }, { stored: options.stored, expanded: true });
	if (!parsed.ok) return parsed;
	checkRepeatRoutes(parsed.definition, calls, outer);
	const source: WorkflowDefinition = { ...parsed.definition, ...graph, blocks: [...blocks.values()] };
	if (source.defaults) source.defaults = defaults as WorkflowDefinition['defaults'];
	// The drawing stays where its author put it. The run shows all the steps,
	// which no longer fit inside the space one call occupied.
	const positions = layoutPositions(parsed.definition);
	for (const n of parsed.definition.nodes) n.position = positions.get(n.id) ?? n.position;
	return { ...parsed, source };
}

export function compileBlocks(value: RecordValue, options: Options, parse: Parser, checkNode: CheckNode, checkBlock: CheckBlock): WorkflowParseResult {
	try {
		return expand(value, options, parse, checkNode, checkBlock);
	} catch (error) {
		if (error instanceof BlockError) return { ok: false, issues: [error.issue] };
		throw error;
	}
}
