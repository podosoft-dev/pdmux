import { describe, expect, it } from 'vitest';
import { renderTemplate, answerKeys, approvalGrants, CLAIM_BRANCHES, approvalTiming, APPROVAL_MINUTES_MAX, APPROVAL_REMINDERS_MAX, APPROVAL_TIMEOUT_BRANCH, asksBeforeNothing, nextApprovalReminder, LEASE_GRANT_PATTERN, LEASE_GRANTS_MAX, WORKFLOW_ANSWER_KEY_LIMIT, approvalOptionLabel, approvalWords, edgeConditions, hostInWorkflowScope, parseWorkflow, resolveInputs, sessionNodeOf, workflowLanguage, WORKFLOW_SCHEMA, type WorkflowDefinition, type WorkflowIssue } from '../src/index.js';

const at = { x: 0, y: 0 };

/** The workflow the lab runs: pick a shell, start Claude, prompt, wait, test, approve, release. */
function lab(): Record<string, unknown> {
	return {
		schema: WORKFLOW_SCHEMA,
		name: 'Fix an issue',
		inputs: [{ key: 'issue', label: 'Issue', type: 'text', required: true }],
		allowBypass: true,
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'pick', type: 'session.pick', config: { want: 'shell', program: 'claude' }, position: at },
			{ id: 'launch', type: 'agent.start', config: { program: 'claude', permissionMode: 'bypass', cwd: '~/project' }, position: at },
			{ id: 'ask', type: 'agent.prompt', config: { text: 'Fix: {{ inputs.issue }}' }, position: at },
			{ id: 'wait', type: 'agent.wait', config: {}, position: at, timeoutMs: 600_000 },
			{ id: 'tests', type: 'host.exec', config: { command: 'python3', args: ['-m', 'unittest'] }, position: at },
			{ id: 'merge', type: 'approval', config: { title: 'Merge?', message: 'exit {{ nodes.tests.output.exitCode }}', options: [{ id: 'yes', label: 'Merge' }, { id: 'no', label: 'Drop' }] }, position: at },
			{ id: 'done', type: 'lease.release', config: {}, position: at },
		],
		edges: [
			{ id: 'e1', from: 'start', to: 'pick', when: 'success' },
			{ id: 'e2', from: 'pick', to: 'launch', when: 'success' },
			{ id: 'e3', from: 'launch', to: 'ask', when: 'success' },
			{ id: 'e4', from: 'ask', to: 'wait', when: 'success' },
			{ id: 'e5', from: 'wait', to: 'tests', when: 'idle' },
			{ id: 'e6', from: 'tests', to: 'merge', when: 'success' },
			{ id: 'e7', from: 'merge', to: 'done', when: 'yes' },
			{ id: 'e8', from: 'merge', to: 'done', when: 'no' },
		],
	};
}

function issuesOf(value: unknown): WorkflowIssue[] {
	const parsed = parseWorkflow(value);
	return parsed.ok ? [] : parsed.issues;
}

function mutate(change: (definition: Record<string, unknown> & { nodes: Record<string, unknown>[]; edges: Record<string, unknown>[] }) => void): Record<string, unknown> {
	const definition = structuredClone(lab()) as Record<string, unknown> & { nodes: Record<string, unknown>[]; edges: Record<string, unknown>[] };
	change(definition);
	return definition;
}

describe('workflow definition', () => {
	it('[TC-PDFLOW-001] the lab workflow parses, and resolves each session node to its pick', () => {
		const parsed = parseWorkflow(lab());
		expect(parsed.ok).toBe(true);
		const definition = (parsed as { definition: WorkflowDefinition }).definition;
		const ask = definition.nodes.find((node) => node.id === 'ask');
		expect(ask && sessionNodeOf(definition, ask)).toBe('pick');
	});

	it('[TC-PDFLOW-042] an approval is written in more languages: words per language on the node, labels per language on an option', () => {
		const merge = (d: { nodes: Record<string, unknown>[] }): Record<string, unknown> => d.nodes.find((node) => node.id === 'merge') as Record<string, unknown>;
		const written = mutate((d) => {
			const config = merge(d).config as Record<string, unknown>;
			config.localized = { ko: { title: '병합할까요?', message: '종료 코드 {{ nodes.tests.output.exitCode }}' } };
			config.options = [{ id: 'yes', label: 'Merge', labels: { ko: '병합' } }, { id: 'no', label: 'Drop', labels: { ko: '버리기' } }];
		});
		expect(issuesOf(written)).toEqual([]);

		const wrong = issuesOf(mutate((d) => {
			const config = merge(d).config as Record<string, unknown>;
			config.localized = { 'ko-KR': { title: 'x' }, en: { subject: 'x' }, ja: { message: '{{ nodes.later.output }}' } };
			config.options = [{ id: 'yes', label: 'Merge', labels: { ko: '' } }, { id: 'no', label: 'Drop', labels: 'drop' }];
		})).map((issue) => `${issue.path} ${issue.code}`);
		expect(wrong).toEqual(expect.arrayContaining([
			'nodes[6].config.localized.ko-KR FIELD_INVALID',
			'nodes[6].config.localized.en.subject UNKNOWN_FIELD',
			'nodes[6].config.options[0].labels.ko FIELD_INVALID',
			'nodes[6].config.options[1].labels FIELD_INVALID',
			// A translated template names nodes by the same rule as the words it translates.
			'nodes[6].config.localized TEMPLATE_UNKNOWN_NODE',
		]));
	});

	it('[TC-PDFLOW-042] a reader gets the words in their language, else the ones the approval was written with', () => {
		const output = {
			title: 'Ship?',
			message: 'Checks passed',
			localized: { ko: { title: '내보낼까요?' } },
			options: [{ id: 'go', label: 'Ship it', labels: { ko: '내보내기' } }, { id: 'stop', label: 'Hold' }],
		};
		expect(workflowLanguage('ko-KR')).toBe('ko');
		expect(workflowLanguage('x')).toBe('');
		expect(approvalWords(output, 'ko-KR')).toEqual({ title: '내보낼까요?', message: 'Checks passed' });
		expect(approvalWords(output, 'en')).toEqual({ title: 'Ship?', message: 'Checks passed' });
		expect(approvalWords(output, null)).toEqual({ title: 'Ship?', message: 'Checks passed' });
		expect(approvalOptionLabel(output.options[0], 'ko')).toBe('내보내기');
		expect(approvalOptionLabel(output.options[0], 'en')).toBe('Ship it');
		// No Korean label: the author's own words, not nothing.
		expect(approvalOptionLabel(output.options[1], 'ko')).toBe('Hold');
		expect(approvalOptionLabel({ id: 'bare' }, 'ko')).toBe('bare');
	});

	it('[TC-PDFLOW-001] a cycle is refused on every node it passes through', () => {
		const issues = issuesOf(mutate((d) => d.edges.push({ id: 'back', from: 'wait', to: 'ask', when: 'waiting' })));
		const cycle = issues.filter((issue) => issue.code === 'CYCLE').map((issue) => issue.nodeId).sort();
		expect(cycle).toEqual(['ask', 'wait']);
	});

	it('[TC-PDFLOW-001] an orphan, an unknown type and an unknown field each name their node', () => {
		const issues = issuesOf(mutate((d) => {
			d.nodes.push({ id: 'lonely', type: 'delay', config: { ms: 5_000 }, position: at });
			d.nodes.push({ id: 'script', type: 'code.run', config: {}, position: at });
			(d.nodes[1] as { config: Record<string, unknown> }).config.shell = 'bash';
		}));
		expect(issues).toEqual(expect.arrayContaining([
			expect.objectContaining({ code: 'ORPHAN', nodeId: 'lonely' }),
			expect.objectContaining({ code: 'UNKNOWN_NODE_TYPE', nodeId: 'script' }),
			expect.objectContaining({ code: 'UNKNOWN_FIELD', nodeId: 'pick', path: 'nodes[1].config.shell' }),
		]));
	});

	it('[TC-PDFLOW-001] an edge condition its source cannot produce is refused on the edge', () => {
		const issues = issuesOf(mutate((d) => {
			(d.edges[6] as { when: string }).when = 'maybe';
			(d.edges[0] as { when: string }).when = 'failure';
		}));
		expect(issues.filter((issue) => issue.code === 'EDGE_BAD_CONDITION').map((issue) => issue.edgeId).sort()).toEqual(['e1', 'e7']);
	});

	it('[TC-PDFLOW-001] exactly one trigger, and nothing leads into it', () => {
		expect(issuesOf(mutate((d) => d.nodes.splice(0, 1))).map((issue) => issue.code)).toContain('TRIGGER_MISSING');
		const two = issuesOf(mutate((d) => {
			d.nodes.push({ id: 'hook', type: 'trigger.webhook', config: {}, position: at });
			d.edges.push({ id: 'e9', from: 'done', to: 'hook', when: 'success' });
		}));
		expect(two).toEqual(expect.arrayContaining([
			expect.objectContaining({ code: 'TRIGGER_MULTIPLE', nodeId: 'hook' }),
			expect.objectContaining({ code: 'TRIGGER_NOT_ROOT', edgeId: 'e9' }),
		]));
	});

	it('[TC-PDFLOW-001] templates may only name declared inputs and nodes that run before', () => {
		const issues = issuesOf(mutate((d) => {
			(d.nodes[3] as { config: Record<string, unknown> }).config.text = '{{ inputs.ticket }} {{ nodes.merge.output.decision }}';
		}));
		expect(issues).toEqual(expect.arrayContaining([
			expect.objectContaining({ code: 'TEMPLATE_UNKNOWN_INPUT', nodeId: 'ask' }),
			expect.objectContaining({ code: 'TEMPLATE_UNKNOWN_NODE', nodeId: 'ask' }),
		]));
		expect(issuesOf(mutate((d) => {
			(d.nodes[3] as { config: Record<string, unknown> }).config.text = '{{ inputs.issue | upper }}';
		}))[0]).toMatchObject({ code: 'TEMPLATE_SYNTAX', nodeId: 'ask' });
	});

	it('[TC-PDFLOW-001] bypass needs allowBypass, and a command is never a template', () => {
		const issues = issuesOf(mutate((d) => {
			d.allowBypass = false;
			(d.nodes[5] as { config: Record<string, unknown> }).config.command = '{{ inputs.issue }}';
		}));
		expect(issues.find((issue) => issue.code === 'BYPASS_NOT_ALLOWED')?.nodeId).toBe('launch');
		expect(issues.find((issue) => issue.nodeId === 'tests')).toMatchObject({ code: 'FIELD_INVALID', path: 'nodes[5].config.command' });
	});

	it('[TC-PDFLOW-071] plan first with bypass on offer needs allowBypass, as bypass does', () => {
		const launch = (d: { nodes: Record<string, unknown>[] }): Record<string, unknown> => d.nodes.find((node) => node.id === 'launch')?.config as Record<string, unknown>;
		const refused = issuesOf(mutate((d) => {
			d.allowBypass = false;
			launch(d).permissionMode = 'planBypass';
		}));
		expect(refused.map((issue) => [issue.code, issue.nodeId])).toEqual([['BYPASS_NOT_ALLOWED', 'launch']]);
		expect(issuesOf(mutate((d) => { launch(d).permissionMode = 'planBypass'; }))).toEqual([]);
		expect(issuesOf(mutate((d) => { d.allowBypass = false; launch(d).permissionMode = 'plan'; }))).toEqual([]);
		expect([asksBeforeNothing('bypass'), asksBeforeNothing('planBypass'), asksBeforeNothing('plan'), asksBeforeNothing(undefined)]).toEqual([true, true, false, false]);
	});

	it('[TC-PDNOTIFY-032] a command may say it only checks, and only with a boolean', () => {
		const tests = (value: unknown) => issuesOf(mutate((d) => { (d.nodes[5] as { config: Record<string, unknown> }).config.readOnly = value; }));
		expect(tests(true).filter((issue) => issue.nodeId === 'tests')).toEqual([]);
		expect(tests('yes').find((issue) => issue.nodeId === 'tests')).toMatchObject({ code: 'FIELD_INVALID', path: 'nodes[5].config.readOnly' });
	});

	it('[TC-PDFLOW-001] a session node with two picks before it must name one', () => {
		const issues = issuesOf(mutate((d) => {
			d.nodes.push({ id: 'pick2', type: 'session.pick', config: { want: 'idle' }, position: at });
			d.edges.push({ id: 'e10', from: 'start', to: 'pick2', when: 'success' });
			d.edges.push({ id: 'e11', from: 'pick2', to: 'ask', when: 'success' });
		}));
		expect(issues.map((issue) => [issue.code, issue.nodeId])).toEqual(expect.arrayContaining([['SESSION_REF_REQUIRED', 'ask'], ['SESSION_REF_REQUIRED', 'wait']]));
	});

	it('[TC-PDFLOW-001] inputs are coerced, defaulted and refused when unknown', () => {
		const declared = [
			{ key: 'count', label: 'Count', type: 'number' as const, default: 2 },
			{ key: 'mode', label: 'Mode', type: 'select' as const, options: ['a', 'b'], required: true },
		];
		expect(resolveInputs(declared, { mode: 'b', count: '5' })).toEqual({ ok: true, values: { count: 5, mode: 'b' } });
		expect(resolveInputs(declared, { mode: 'b' })).toEqual({ ok: true, values: { count: 2, mode: 'b' } });
		const bad = resolveInputs(declared, { mode: 'c', extra: 1 });
		expect(bad.ok ? [] : bad.issues.map((issue) => issue.code).sort()).toEqual(['FIELD_INVALID', 'UNKNOWN_FIELD']);
	});

	it('[TC-PDFLOW-014] a host is in scope when the workflow and the pick both allow it', () => {
		const lab = { id: 'h1', tags: ['lab', 'gpu'] };
		const office = { id: 'h2', tags: ['office'] };
		expect(hostInWorkflowScope(lab, undefined)).toBe(true);
		expect(hostInWorkflowScope(lab, { tags: [] }, { hostIds: [] })).toBe(true);
		expect(hostInWorkflowScope(lab, { tags: ['lab'] })).toBe(true);
		expect(hostInWorkflowScope(office, { tags: ['lab'] })).toBe(false);
		expect(hostInWorkflowScope(lab, { tags: ['lab'] }, { hostIds: ['h2'] })).toBe(false);
		expect(hostInWorkflowScope(office, { hostIds: ['h1', 'h2'] }, { tags: ['office'] })).toBe(true);
	});
});

describe('event triggers and HTTP requests', () => {
	function flow(trigger: Record<string, unknown>, steps: Record<string, unknown>[] = []): Record<string, unknown> {
		const nodes = [{ id: 'start', position: at, ...trigger }, ...steps.map((step) => ({ position: at, ...step }))];
		return {
			schema: WORKFLOW_SCHEMA,
			name: 'On an event',
			inputs: [],
			nodes,
			edges: steps.map((step, index) => ({ id: `e${index}`, from: index === 0 ? 'start' : String(steps[index - 1]?.id), to: String(step.id), when: 'success' })),
		};
	}
	const codes = (value: unknown): string[] => issuesOf(value).map((issue) => `${issue.code} ${issue.path}`);

	it('[TC-PDFLOW-029] an event trigger names one of the five events, and a program only for an event about one', () => {
		expect(parseWorkflow(flow({ type: 'trigger.event', config: { event: 'session.waiting', program: 'claude', minSeverity: 'warning' } })).ok).toBe(true);
		expect(parseWorkflow(flow({ type: 'trigger.event', config: { event: 'workflow.run.failed' } })).ok).toBe(true);
		expect(codes(flow({ type: 'trigger.event', config: {} }))).toEqual(['FIELD_REQUIRED nodes[0].config.event']);
		// The workflow's own chatter is not a trigger: only `workflow.run.failed` is.
		expect(codes(flow({ type: 'trigger.event', config: { event: 'workflow.run.started' } }))).toEqual(['FIELD_INVALID nodes[0].config.event']);
		expect(codes(flow({ type: 'trigger.event', config: { event: 'host.offline', program: 'claude' } }))).toEqual(['EVENT_PROGRAM_UNSUPPORTED nodes[0].config.program']);
		expect(codes(flow({ type: 'trigger.event', config: { event: 'session.waiting', minSeverity: 'loud' } }))).toEqual(['FIELD_INVALID nodes[0].config.minSeverity']);
	});

	it('[TC-PDFLOW-030] an HTTP request names a connection and a path, never a URL', () => {
		const request = (config: Record<string, unknown>) => flow({ type: 'trigger.manual', config: {} }, [{ id: 'call', type: 'http.request', config }]);
		expect(parseWorkflow(request({ connection: 'tracker', method: 'POST', path: '/issues/{{ trigger.body.id }}?x=1', body: { title: '{{ trigger.body.title }}', n: 3, tags: ['a', '{{ trigger.body.tag }}'] } })).ok).toBe(true);
		expect(codes(request({ connection: 'tracker', method: 'GET', path: 'https://evil.example/x' }))).toEqual(['FIELD_INVALID nodes[1].config.path']);
		expect(codes(request({ connection: 'tracker', method: 'GET', path: '//evil.example/x' }))).toEqual(['FIELD_INVALID nodes[1].config.path']);
		expect(codes(request({ connection: 'https://tracker', method: 'GET', path: '/x' }))).toEqual(['FIELD_INVALID nodes[1].config.connection']);
		expect(codes(request({ connection: 'tracker', method: 'TRACE', path: '/x' }))).toEqual(['FIELD_INVALID nodes[1].config.method']);
		expect(codes(request({ connection: 'tracker', method: 'GET', path: '/x', body: { a: 1 } }))).toEqual(['HTTP_BODY_NOT_ALLOWED nodes[1].config.body']);
		// A body is JSON whose strings are templates: a bad template and a function are refused there.
		expect(codes(request({ connection: 'tracker', method: 'POST', path: '/x', body: { a: '{{ nope }}' } }))).toEqual(['TEMPLATE_SYNTAX nodes[1].config.body']);
		expect(codes(request({ connection: 'tracker', method: 'POST', path: '/x', body: { a: '{{ nodes.later.output.x }}' } }))).toEqual(['TEMPLATE_UNKNOWN_NODE nodes[1].config.body']);
		expect(codes(request({ connection: 'tracker', method: 'POST', path: '/x', body: { a: 'x'.repeat(17_000) } }))).toEqual(['FIELD_INVALID nodes[1].config.body']);
		let deep: unknown = 'leaf';
		for (let level = 0; level < 20; level++) deep = { level: deep };
		expect(codes(request({ connection: 'tracker', method: 'POST', path: '/x', body: deep }))).toEqual(['FIELD_INVALID nodes[1].config.body']);
	});
	it('[TC-PDFLOW-033] issue.find takes the next match and branches found or none; issue.update changes one in a step', () => {
		const find = (config: Record<string, unknown>) => flow({ type: 'trigger.manual', config: {} }, [{ id: 'find', type: 'issue.find', config }]);
		const queue = flow({ type: 'trigger.manual', config: {} }, [
			{ id: 'find', type: 'issue.find', config: { connection: 'github', project: 'acme/app', labels: ['ready', 'good first issue'], author: 'octo', order: 'oldest' } },
			{ id: 'claim', type: 'issue.update', config: { connection: 'github', issue: '{{ nodes.find.output.key }}', addLabels: ['working'], removeLabels: ['ready'] } },
			{ id: 'done', type: 'issue.update', config: { connection: 'github', issue: '{{ nodes.find.output.key }}', status: 'closed', comment: 'Fixed in {{ nodes.claim.output.key }}.\n\n```\nok\n```' } },
		]);
		expect(parseWorkflow(queue).ok).toBe(true);
		expect(edgeConditions({ type: 'issue.find', config: {} })).toEqual(['success', 'failure', 'found', 'none']);
		expect(parseWorkflow(find({ connection: 'jira', project: 'OPS', labels: ['auto'], jql: 'priority = High' })).ok).toBe(true);
		// The connection decides where it goes; a URL is not a connection name.
		expect(codes(find({ connection: 'https://api.github.com' }))).toEqual(['FIELD_INVALID nodes[1].config.connection']);
		expect(codes(find({ connection: 'github', project: 'not a repo' }))).toEqual(['FIELD_INVALID nodes[1].config.project']);
		// A comma would split GitHub's label filter; a quote would have to be escaped in JQL.
		expect(codes(find({ connection: 'github', labels: ['a,b'] }))).toEqual(['FIELD_INVALID nodes[1].config.labels[0]']);
		expect(codes(find({ connection: 'github', labels: ['say "hi"'] }))).toEqual(['FIELD_INVALID nodes[1].config.labels[0]']);
		expect(codes(find({ connection: 'github', labels: [' padded '] }))).toEqual(['FIELD_INVALID nodes[1].config.labels[0]']);
		expect(codes(find({ connection: 'jira', jql: 'project = OPS ORDER BY created DESC' }))).toEqual(['ISSUE_QUERY_ORDER nodes[1].config.jql']);
		// JQL is text the author wrote, never a template a webhook fills in: one that reads like a template is refused, and one saved before still loads.
		const braces = find({ connection: 'jira', jql: 'summary ~ "{{ trigger.body.x }}"' });
		expect(codes(braces)).toEqual(['FIELD_INVALID nodes[1].config.jql']);
		expect(parseWorkflow(braces, { stored: true }).ok).toBe(true);

		const update = (config: Record<string, unknown>) => flow({ type: 'trigger.manual', config: {} }, [{ id: 'up', type: 'issue.update', config }]);
		expect(codes(update({ connection: 'github', issue: 'acme/app#1' }))).toEqual(['ISSUE_UPDATE_EMPTY nodes[1].config']);
		expect(codes(update({ connection: 'github', issue: 'acme/app#1', addLabels: ['x'], removeLabels: ['x'] }))).toEqual(['ISSUE_LABEL_CONFLICT nodes[1].config.removeLabels']);
		expect(codes(update({ connection: 'github', status: 'closed' }))).toEqual(['FIELD_REQUIRED nodes[1].config.issue']);
		expect(codes(update({ connection: 'github', issue: 'acme/app#1', status: 'Done\nnow' }))).toEqual(['FIELD_INVALID nodes[1].config.status']);
		expect(codes(update({ connection: 'github', issue: '{{ nodes.later.output.key }}', status: 'closed' }))).toEqual(['TEMPLATE_UNKNOWN_NODE nodes[1].config.issue']);
		expect(codes(update({ connection: 'github', issue: 'acme/app#1', comment: 'x'.repeat(16_001) }))).toEqual(['FIELD_INVALID nodes[1].config.comment']);
	});
});

describe('issue.get and the assignee of issue.update', () => {
	function flow(steps: Record<string, unknown>[]): Record<string, unknown> {
		return {
			schema: WORKFLOW_SCHEMA,
			name: 'Read an issue',
			inputs: [],
			nodes: [{ id: 'start', type: 'trigger.manual', config: {}, position: at }, ...steps.map((step) => ({ position: at, ...step }))],
			edges: steps.map((step, index) => ({ id: `e${index}`, from: index === 0 ? 'start' : String(steps[index - 1]?.id), to: String(step.id), when: 'success' })),
		};
	}
	const codes = (value: unknown): string[] => issuesOf(value).map((issue) => `${issue.code} ${issue.path}`);
	const get = (config: Record<string, unknown>) => flow([{ id: 'read', type: 'issue.get', config }]);
	const update = (config: Record<string, unknown>) => flow([{ id: 'up', type: 'issue.update', config }]);

	it('[TC-PDFLOW-117] issue.get takes a connection, an issue key template, a comment count of 0 to 50 and a yes or no for attachments', () => {
		expect(parseWorkflow(get({ connection: 'github', issue: 'acme/app#5' })).ok).toBe(true);
		expect(parseWorkflow(get({ connection: 'jira', issue: '{{ trigger.body.key }}', comments: 50, attachments: true })).ok).toBe(true);
		expect(parseWorkflow(get({ connection: 'jira', issue: 'OPS-1', comments: 0 })).ok).toBe(true);
		expect(codes(get({ connection: 'github' }))).toEqual(['FIELD_REQUIRED nodes[1].config.issue']);
		expect(codes(get({ issue: 'OPS-1' }))).toEqual(['FIELD_REQUIRED nodes[1].config.connection']);
		expect(codes(get({ connection: 'https://api.github.com', issue: 'OPS-1' }))).toEqual(['FIELD_INVALID nodes[1].config.connection']);
		expect(codes(get({ connection: 'github', issue: 'a#1', comments: 51 }))).toEqual(['FIELD_INVALID nodes[1].config.comments']);
		expect(codes(get({ connection: 'github', issue: 'a#1', comments: -1 }))).toEqual(['FIELD_INVALID nodes[1].config.comments']);
		expect(codes(get({ connection: 'github', issue: 'a#1', comments: 2.5 }))).toEqual(['FIELD_INVALID nodes[1].config.comments']);
		expect(codes(get({ connection: 'github', issue: 'a#1', attachments: 'yes' }))).toEqual(['FIELD_INVALID nodes[1].config.attachments']);
		expect(codes(get({ connection: 'github', issue: 'a#1', download: true }))).toEqual(['UNKNOWN_FIELD nodes[1].config.download']);
		expect(codes(get({ connection: 'github', issue: '{{ nodes.later.output.key }}' }))).toEqual(['TEMPLATE_UNKNOWN_NODE nodes[1].config.issue']);
		// A read has no found or none branch: it either reads the issue or fails.
		expect(edgeConditions({ type: 'issue.get', config: {} })).toEqual(['success', 'failure']);
	});

	it('[TC-PDFLOW-118] issue.update takes an assignee as one change, and a definition without one is unchanged', () => {
		expect(parseWorkflow(update({ connection: 'github', issue: 'acme/app#1', assignee: 'octo' })).ok).toBe(true);
		expect(parseWorkflow(update({ connection: 'github', issue: 'acme/app#1', assignee: '@me' })).ok).toBe(true);
		expect(parseWorkflow(update({ connection: 'jira', issue: 'OPS-1', assignee: '712020:0a1b-2c3d' })).ok).toBe(true);
		expect(parseWorkflow(update({ connection: 'github', issue: 'acme/app#1', assignee: 'octo', comment: 'x' })).ok).toBe(true);
		// An assignee is a change, so it alone is not an empty update.
		expect(codes(update({ connection: 'github', issue: 'acme/app#1' }))).toEqual(['ISSUE_UPDATE_EMPTY nodes[1].config']);
		expect(codes(update({ connection: 'github', issue: 'acme/app#1', assignee: 'two words' }))).toEqual(['FIELD_INVALID nodes[1].config.assignee']);
		expect(codes(update({ connection: 'github', issue: 'acme/app#1', assignee: '{{ nodes.x.output.a }}' }))).toEqual(['FIELD_INVALID nodes[1].config.assignee']);
		expect(codes(update({ connection: 'github', issue: 'acme/app#1', assignee: 'x'.repeat(129) }))).toEqual(['FIELD_INVALID nodes[1].config.assignee']);
		// The updates a definition had before the field existed parse as they did.
		expect(parseWorkflow(update({ connection: 'github', issue: 'acme/app#1', addLabels: ['a'], removeLabels: ['b'], status: 'closed', comment: 'done' })).ok).toBe(true);
		expect(codes(update({ connection: 'github', issue: 'acme/app#1', addLabels: ['x'], removeLabels: ['x'] }))).toEqual(['ISSUE_LABEL_CONFLICT nodes[1].config.removeLabels']);
	});
});

describe('[TC-PDFLOW-056] agent.start takes plan mode', () => {
	it('parses permissionMode plan and still refuses a mode nobody knows', () => {
		const launch = (d: { nodes: Record<string, unknown>[] }): Record<string, unknown> => d.nodes.find((node) => node.id === 'launch')?.config as Record<string, unknown>;
		expect(issuesOf(mutate((d) => { launch(d).permissionMode = 'plan'; }))).toEqual([]);
		expect(issuesOf(mutate((d) => { launch(d).permissionMode = 'yolo'; })).map((issue) => issue.code)).toEqual(['FIELD_INVALID']);
	});
});

describe('[TC-PDFLOW-057] agent.answer', () => {
	const answer = (config: Record<string, unknown>): Record<string, unknown> =>
		mutate((d) => {
			d.nodes.push({ id: 'reply', type: 'agent.answer', config, position: at });
			d.edges.push({ id: 'e9', from: 'wait', to: 'reply', when: 'waiting' });
		});
	const codes = (config: Record<string, unknown>): string[] => issuesOf(answer(config)).map((issue) => issue.code);

	it('takes a choice, keys or text, and refuses both a choice and keys, or nothing at all', () => {
		expect(codes({ choice: 2 })).toEqual([]);
		expect(codes({ keys: ['escape'] })).toEqual([]);
		expect(codes({ text: 'yes, {{ inputs.issue }}', submit: false })).toEqual([]);
		expect(codes({ choice: 1, text: 'because', timeoutSec: 30 })).toEqual([]);
		expect(codes({ choice: [1, 3] })).toEqual([]);
		expect(codes({ choice: [2], text: 'a reason' })).toEqual([]);
		expect(codes({ choice: [1, 2], text: 'a reason' })).toEqual(['ANSWER_CHOICES_TEXT']);
		expect(codes({ choice: 1, keys: ['enter'] })).toEqual(['ANSWER_CHOICE_AND_KEYS']);
		expect(codes({})).toEqual(['ANSWER_EMPTY']);
	});

	it('bounds the choice, the keys and the time', () => {
		expect(codes({ choice: 0 })).toEqual(['FIELD_INVALID']);
		expect(codes({ choice: 9 })).toEqual(['FIELD_INVALID']);
		expect(codes({ choice: [] })).toEqual(['FIELD_INVALID']);
		expect(codes({ choice: [1, 1, 1, 1, 1] })).toEqual(['FIELD_INVALID']);
		// Each value is in bounds; together they press more keys than one dispatch carries.
		expect(answerKeys({ choice: [8, 8, 8, 7] })).toHaveLength(WORKFLOW_ANSWER_KEY_LIMIT);
		expect(codes({ choice: [8, 8, 8, 7] })).toEqual([]);
		expect(answerKeys({ choice: [8, 8, 8, 8] })).toHaveLength(WORKFLOW_ANSWER_KEY_LIMIT + 1);
		expect(issuesOf(answer({ choice: [8, 8, 8, 8] }))).toMatchObject([{ code: 'ANSWER_TOO_MANY_KEYS', path: expect.stringMatching(/\.choice$/), message: expect.stringContaining('33 keys') }]);
		expect(codes({ choice: [1, 9] })).toEqual(['FIELD_INVALID']);
		expect(codes({ choice: 1.5 })).toEqual(['FIELD_INVALID']);
		expect(codes({ keys: ['f1'] })).toEqual(['FIELD_INVALID']);
		expect(codes({ keys: Array.from({ length: 33 }, () => 'down') })).toEqual(['FIELD_INVALID']);
		expect(codes({ choice: 1, timeoutSec: 301 })).toEqual(['FIELD_INVALID']);
	});

	it('presses the n-th option as down n-1 times and Enter, types on the row with text, and submits several answers', () => {
		expect(answerKeys({ choice: 1 })).toEqual(['enter']);
		expect(answerKeys({ choice: 3 })).toEqual(['down', 'down', 'enter']);
		// The text goes on the option's own row; the dispatch's submit is its Enter.
		expect(answerKeys({ choice: 4, text: 'something else' })).toEqual(['down', 'down', 'down']);
		expect(answerKeys({ choice: [2], text: 'why' })).toEqual(['down']);
		// One answer per question, then the submit row.
		expect(answerKeys({ choice: [1, 3] })).toEqual(['enter', 'down', 'down', 'enter', 'enter']);
		expect(answerKeys({ keys: ['tab', 'y'] })).toEqual(['tab', 'y']);
		expect(answerKeys({ text: 'only' })).toEqual([]);
	});
});

describe('[TC-PDFLOW-061] what a cancel does to the AI CLIs', () => {
	it('takes onCancel leave or interrupt, keeps it, and refuses anything else', () => {
		for (const onCancel of ['leave', 'interrupt']) {
			const parsed = parseWorkflow({ ...lab(), onCancel });
			expect(parsed.ok && parsed.definition.onCancel).toBe(onCancel);
		}
		const plain = parseWorkflow(lab());
		expect(plain.ok && plain.definition.onCancel).toBeUndefined();
		expect(issuesOf({ ...lab(), onCancel: 'close' }).map((issue) => [issue.path, issue.code])).toEqual([['onCancel', 'FIELD_INVALID']]);
	});
});

describe('agent.judge', () => {
	const choices = [
		{ id: 'accept', description: 'The plan is sound' },
		{ id: 'revise', description: 'The plan needs changes' },
	];
	function judged(config: Record<string, unknown>, when = 'accept'): Record<string, unknown> {
		return {
			schema: WORKFLOW_SCHEMA,
			name: 'Judge',
			nodes: [
				{ id: 'start', type: 'trigger.manual', config: {}, position: at },
				{ id: 'judge', type: 'agent.judge', config: { hostId: '11111111-1111-4111-8111-111111111111', prompt: 'Is it fine?', choices, ...config }, position: at },
				{ id: 'done', type: 'notify', config: { title: 'Done' }, position: at },
			],
			edges: [
				{ id: 'e1', from: 'start', to: 'judge', when: 'success' },
				{ id: 'e2', from: 'judge', to: 'done', when },
			],
		};
	}

	it('[TC-PDFLOW-065] a valid node parses, and each choice id is a branch an edge may use', () => {
		expect(issuesOf(judged({ model: 'sonnet', command: 'claude', cwd: '~/work', timeoutSec: 60 }))).toEqual([]);
		expect(issuesOf(judged({}, 'revise'))).toEqual([]);
		expect(edgeConditions({ type: 'agent.judge', config: { choices } })).toEqual(['success', 'failure', 'accept', 'revise']);
		expect(issuesOf(judged({}, 'nope')).map((issue) => issue.code)).toContain('EDGE_BAD_CONDITION');
	});

	it('[TC-PDFLOW-065] duplicate ids, a bad id, one choice and nine choices are refused', () => {
		const paths = (config: Record<string, unknown>) => issuesOf(judged(config)).map((issue) => `${issue.code} ${issue.path}`);
		expect(paths({ choices: [choices[0], { id: 'accept', description: 'again' }] })).toContain('DUPLICATE_ID nodes[1].config.choices[1].id');
		expect(paths({ choices: [choices[0], { id: 'Bad_Id', description: 'x' }] })).toContain('FIELD_INVALID nodes[1].config.choices[1].id');
		expect(paths({ choices: [choices[0], { id: 'failure', description: 'x' }] })).toContain('FIELD_INVALID nodes[1].config.choices[1].id');
		expect(paths({ choices: [choices[0]] })).toContain('FIELD_INVALID nodes[1].config.choices');
		const nine = Array.from({ length: 9 }, (_, index) => ({ id: `c${String.fromCharCode(97 + index)}`, description: 'x' }));
		expect(paths({ choices: nine })).toContain('FIELD_INVALID nodes[1].config.choices');
		expect(paths({ choices: nine.slice(0, 8) })).not.toContain('FIELD_INVALID nodes[1].config.choices');
		expect(paths({ prompt: 'x'.repeat(16_001) })).toContain('FIELD_INVALID nodes[1].config.prompt');
		expect(paths({ timeoutSec: 5 })).toContain('FIELD_INVALID nodes[1].config.timeoutSec');
	});

	it('[TC-PDFLOW-065] a choice may carry the words a person reads, shaped as an approval option, and the id stays the branch', () => {
		const labelled = [
			{ id: 'accept', description: 'The plan is sound', label: 'Accept', labels: { de: 'Annehmen' } },
			{ id: 'revise', description: 'The plan needs changes' },
		];
		expect(issuesOf(judged({ choices: labelled }))).toEqual([]);
		expect(edgeConditions({ type: 'agent.judge', config: { choices: labelled } })).toEqual(['success', 'failure', 'accept', 'revise']);
		expect(approvalOptionLabel(labelled[0], 'de-DE')).toBe('Annehmen');
		expect(approvalOptionLabel(labelled[0], 'en')).toBe('Accept');
		expect(approvalOptionLabel(labelled[1], 'en')).toBe('revise');
		const paths = (config: Record<string, unknown>) => issuesOf(judged(config)).map((issue) => `${issue.code} ${issue.path}`);
		expect(paths({ choices: [{ ...choices[0], label: '' }, choices[1]] })).toContain('FIELD_INVALID nodes[1].config.choices[0].label');
		expect(paths({ choices: [{ ...choices[0], label: 'x'.repeat(81) }, choices[1]] })).toContain('FIELD_INVALID nodes[1].config.choices[0].label');
		expect(paths({ choices: [{ ...choices[0], labels: { korean: 'x' } }, choices[1]] })).toContain('FIELD_INVALID nodes[1].config.choices[0].labels.korean');
		expect(paths({ choices: [{ ...choices[0], title: 'x' }, choices[1]] }).join()).toContain('nodes[1].config.choices[0].title');
	});

	it('[TC-PDFLOW-065] it names a host or a session, and needs one of them', () => {
		expect(issuesOf(judged({ hostId: undefined })).map((issue) => issue.code)).toContain('SESSION_REF_REQUIRED');
		expect(issuesOf(judged({ session: 'pick' })).map((issue) => issue.message).join()).toContain('a host or a session, not both');
	});
});

describe('[TC-PDFLOW-155] an approval option may grant permissions to the session the run holds', () => {
	const merge = (d: { nodes: Record<string, unknown>[] }): Record<string, unknown> => (d.nodes.find((node) => node.id === 'merge') as { config: Record<string, unknown> }).config;
	const granting = (grants: unknown, extra: (d: Record<string, unknown> & { nodes: Record<string, unknown>[]; edges: Record<string, unknown>[] }) => void = () => undefined) =>
		mutate((d) => {
			(merge(d).options as Record<string, unknown>[])[0]!.grants = grants;
			extra(d);
		});

	it('[TC-PDFLOW-155] lists 1 to 8 names, and the one pick before it is where they go', () => {
		const parsed = parseWorkflow(granting(['push-main', 'deploy']));
		expect(parsed.ok).toBe(true);
		const definition = (parsed as { definition: WorkflowDefinition }).definition;
		const node = definition.nodes.find((candidate) => candidate.id === 'merge')!;
		expect(sessionNodeOf(definition, node)).toBe('pick');
		expect([...approvalGrants(node.config)]).toEqual([['yes', ['push-main', 'deploy']]]);
		expect(LEASE_GRANT_PATTERN.source).toBe('^[a-z][a-z0-9-]{0,31}$');
		expect(LEASE_GRANTS_MAX).toBe(8);
	});

	it('[TC-PDFLOW-155] refuses a name that is not one, a repeated name, an empty list and more than eight', () => {
		const codes = (grants: unknown) => issuesOf(granting(grants)).filter((issue) => issue.nodeId === 'merge').map((issue) => [issue.code, issue.path]);
		expect(codes(['Push'])).toEqual([['GRANT_NAME_INVALID', 'nodes[6].config.options[0].grants[0]']]);
		expect(codes(['push main'])).toEqual([['GRANT_NAME_INVALID', 'nodes[6].config.options[0].grants[0]']]);
		expect(codes(['a'.repeat(33)])).toEqual([['GRANT_NAME_INVALID', 'nodes[6].config.options[0].grants[0]']]);
		expect(codes(['deploy', 'deploy'])).toEqual([['DUPLICATE_ID', 'nodes[6].config.options[0].grants[1]']]);
		expect(codes([])).toEqual([['GRANTS_INVALID', 'nodes[6].config.options[0].grants']]);
		expect(codes('deploy')).toEqual([['GRANTS_INVALID', 'nodes[6].config.options[0].grants']]);
		expect(codes(Array.from({ length: 9 }, (_, index) => `g${index}`))).toEqual([['GRANTS_INVALID', 'nodes[6].config.options[0].grants']]);
		expect(codes(Array.from({ length: 8 }, (_, index) => `g${index}`))).toEqual([]);
	});

	it('[TC-PDFLOW-155] with two picks before it, names the one; a name that is no pick before it is refused', () => {
		const twoPicks = (d: { nodes: Record<string, unknown>[]; edges: Record<string, unknown>[] }) => {
			d.nodes.push({ id: 'pick2', type: 'session.pick', config: { want: 'idle' }, position: at });
			d.edges.push({ id: 'e10', from: 'start', to: 'pick2', when: 'success' });
			d.edges.push({ id: 'e11', from: 'pick2', to: 'merge', when: 'success' });
		};
		const unnamed = issuesOf(granting(['deploy'], twoPicks)).filter((issue) => issue.nodeId === 'merge');
		expect(unnamed.map((issue) => [issue.code, issue.path])).toEqual([['SESSION_REF_REQUIRED', 'nodes[6].config.session']]);
		expect(unnamed[0]?.message).toMatch(/lease these permissions go to/);
		expect(issuesOf(granting(['deploy'], (d) => { twoPicks(d); merge(d).session = 'pick2'; })).filter((issue) => issue.nodeId === 'merge')).toEqual([]);
		expect(issuesOf(granting(['deploy'], (d) => { merge(d).session = 'tests'; })).filter((issue) => issue.nodeId === 'merge').map((issue) => issue.code)).toEqual(['SESSION_REF_INVALID']);
		// An approval that grants nothing needs no session, as before.
		expect(issuesOf(mutate(twoPicks)).filter((issue) => issue.nodeId === 'merge')).toEqual([]);
	});

	it('[TC-PDFLOW-155] an approval with no pick before it cannot grant', () => {
		const issues = issuesOf(granting(['deploy'], (d) => {
			d.nodes = d.nodes.filter((node) => node.id === 'start' || node.id === 'merge');
			d.edges = [{ id: 'e1', from: 'start', to: 'merge', when: 'success' }];
			merge(d).message = 'ok';
		}));
		expect(issues.map((issue) => [issue.code, issue.nodeId])).toEqual([['SESSION_REF_REQUIRED', 'merge']]);
	});
});

describe('[TC-PDFLOW-246] an approval may set a time limit and reminders; one without them is as it was', () => {
	const merge = (d: { nodes: Record<string, unknown>[] }): Record<string, unknown> & { config: Record<string, unknown> } =>
		d.nodes.find((node) => node.id === 'merge') as Record<string, unknown> & { config: Record<string, unknown> };
	const timed = (config: Record<string, unknown>, extra: (d: Record<string, unknown> & { nodes: Record<string, unknown>[]; edges: Record<string, unknown>[] }) => void = () => undefined) =>
		mutate((d) => {
			Object.assign(merge(d).config, config);
			extra(d);
		});

	it('[TC-PDFLOW-246] a stored approval without them has only its answers as branches and no timing', () => {
		const node = (parseWorkflow(lab()) as { definition: WorkflowDefinition }).definition.nodes.find((candidate) => candidate.id === 'merge')!;
		expect(edgeConditions(node)).toEqual(['success', 'failure', 'yes', 'no']);
		expect(approvalTiming(node.config)).toEqual({ limitMs: null, reminders: null });
		// An edge on `timeout` from it is refused, as any branch it does not have.
		expect(issuesOf(mutate((d) => { d.edges.push({ id: 'e9', from: 'merge', to: 'done', when: 'timeout' }); })).map((issue) => issue.code)).toEqual(['EDGE_BAD_CONDITION']);
	});

	it('[TC-PDFLOW-246] a time limit adds the timeout branch, and the settings read as milliseconds', () => {
		const value = timed({ timeLimitMinutes: 120, remindAfterMinutes: 30, remindEveryMinutes: 20, remindTimes: 3 }, (d) => {
			d.edges.push({ id: 'e9', from: 'merge', to: 'done', when: 'timeout' });
		});
		const parsed = parseWorkflow(value);
		expect(parsed.ok).toBe(true);
		const node = (parsed as { definition: WorkflowDefinition }).definition.nodes.find((candidate) => candidate.id === 'merge')!;
		expect(edgeConditions(node)).toEqual(['success', 'failure', 'yes', 'no', APPROVAL_TIMEOUT_BRANCH]);
		expect(approvalTiming(node.config)).toEqual({ limitMs: 120 * 60_000, reminders: { firstMs: 30 * 60_000, everyMs: 20 * 60_000, times: 3 } });
		// One reminder needs no spacing; reminders alone set no limit and add no branch.
		const once = (parseWorkflow(timed({ remindAfterMinutes: 30 })) as { definition: WorkflowDefinition }).definition.nodes.find((candidate) => candidate.id === 'merge')!;
		expect(approvalTiming(once.config)).toEqual({ limitMs: null, reminders: { firstMs: 30 * 60_000, everyMs: null, times: 1 } });
		expect(edgeConditions(once)).not.toContain(APPROVAL_TIMEOUT_BRANCH);
	});
});

describe('[TC-PDFLOW-247] an approval refuses time settings that cannot work together', () => {
	const merge = (d: { nodes: Record<string, unknown>[] }): Record<string, unknown> & { config: Record<string, unknown> } =>
		d.nodes.find((node) => node.id === 'merge') as Record<string, unknown> & { config: Record<string, unknown> };
	const timed = (config: Record<string, unknown>, own: Record<string, unknown> = {}) =>
		mutate((d) => {
			Object.assign(merge(d).config, config);
			Object.assign(merge(d), own);
		});
	const codes = (value: unknown) => issuesOf(value).filter((issue) => issue.nodeId === 'merge').map((issue) => [issue.code, issue.path]);

	it('[TC-PDFLOW-247] keeps each number in its bounds, at most ten reminders', () => {
		expect(codes(timed({ timeLimitMinutes: 0 }))).toEqual([['FIELD_INVALID', 'nodes[6].config.timeLimitMinutes']]);
		expect(codes(timed({ timeLimitMinutes: APPROVAL_MINUTES_MAX + 1 }))).toEqual([['FIELD_INVALID', 'nodes[6].config.timeLimitMinutes']]);
		expect(codes(timed({ timeLimitMinutes: 1.5 }))).toEqual([['FIELD_INVALID', 'nodes[6].config.timeLimitMinutes']]);
		expect(codes(timed({ remindAfterMinutes: 10, remindEveryMinutes: 4, remindTimes: 2 }))).toEqual([['FIELD_INVALID', 'nodes[6].config.remindEveryMinutes']]);
		expect(codes(timed({ remindAfterMinutes: 10, remindEveryMinutes: 5, remindTimes: APPROVAL_REMINDERS_MAX + 1 }))).toEqual([['FIELD_INVALID', 'nodes[6].config.remindTimes']]);
		expect(codes(timed({ remindAfterMinutes: 10, remindEveryMinutes: 5, remindTimes: APPROVAL_REMINDERS_MAX }))).toEqual([]);
		expect(APPROVAL_REMINDERS_MAX).toBe(10);
	});

	it('[TC-PDFLOW-247] a reminder needs its first time, and more than one needs the time between', () => {
		expect(codes(timed({ remindEveryMinutes: 30 }))).toEqual([['REMIND_INCOMPLETE', 'nodes[6].config.remindAfterMinutes']]);
		expect(codes(timed({ remindTimes: 2, remindEveryMinutes: 30 }))).toEqual([['REMIND_INCOMPLETE', 'nodes[6].config.remindAfterMinutes']]);
		expect(codes(timed({ remindAfterMinutes: 10, remindTimes: 2 }))).toEqual([['REMIND_INCOMPLETE', 'nodes[6].config.remindEveryMinutes']]);
		expect(codes(timed({ remindAfterMinutes: 10, remindTimes: 1 }))).toEqual([]);
	});

	it('[TC-PDFLOW-247] the first reminder comes before the wait ends: the time limit, the step timeout or seven days', () => {
		expect(codes(timed({ timeLimitMinutes: 30, remindAfterMinutes: 30 }))).toEqual([['REMIND_AFTER_LIMIT', 'nodes[6].config.remindAfterMinutes']]);
		expect(codes(timed({ timeLimitMinutes: 30, remindAfterMinutes: 29 }))).toEqual([]);
		expect(codes(timed({ remindAfterMinutes: 10 }, { timeoutMs: 600_000 }))).toEqual([['REMIND_AFTER_LIMIT', 'nodes[6].config.remindAfterMinutes']]);
		expect(codes(timed({ remindAfterMinutes: 7 * 24 * 60 }))).toEqual([['REMIND_AFTER_LIMIT', 'nodes[6].config.remindAfterMinutes']]);
		expect(codes(timed({ remindAfterMinutes: 7 * 24 * 60 - 1 }))).toEqual([]);
	});

	it('[TC-PDFLOW-247] a time limit and the step timeout are not both set, and no answer is called timeout', () => {
		expect(codes(timed({ timeLimitMinutes: 30 }, { timeoutMs: 60_000 }))).toEqual([['TIME_LIMIT_WITH_TIMEOUT', 'nodes[6].config.timeLimitMinutes']]);
		const answer = mutate((d) => {
			Object.assign(merge(d).config, { timeLimitMinutes: 30 });
			(merge(d).config.options as Record<string, unknown>[])[1]!.id = 'timeout';
			d.edges = d.edges.filter((edge) => edge.when !== 'no');
		});
		expect(codes(answer)).toEqual([['TIMEOUT_OPTION_ID', 'nodes[6].config.options[1].id']]);
		// Without a time limit an answer may still be called timeout, as before.
		expect(codes(mutate((d) => { (merge(d).config.options as Record<string, unknown>[])[1]!.id = 'timeout'; d.edges = d.edges.filter((edge) => edge.when !== 'no'); }))).toEqual([]);
	});
});

describe('[TC-PDFLOW-248] reminders go out on their schedule, at most their count, never in a burst', () => {
	const start = Date.parse('2026-12-14T00:00:00Z');
	const minute = 60_000;
	const reminders = { firstMs: 30 * minute, everyMs: 20 * minute, times: 3 };

	it('[TC-PDFLOW-248] the first after its minutes, then every spacing, and none past the count', () => {
		expect(nextApprovalReminder(reminders, start, 0, null)).toBe(start + 30 * minute);
		expect(nextApprovalReminder(reminders, start, 1, start + 30 * minute)).toBe(start + 50 * minute);
		expect(nextApprovalReminder(reminders, start, 2, start + 50 * minute)).toBe(start + 70 * minute);
		expect(nextApprovalReminder(reminders, start, 3, start + 70 * minute)).toBeNull();
		expect(nextApprovalReminder({ ...reminders, everyMs: null, times: 1 }, start, 1, start + 30 * minute)).toBeNull();
	});

	it('[TC-PDFLOW-248] after a server was down through three of them, one goes out and the next keeps its spacing', () => {
		const back = start + 95 * minute;
		const due = nextApprovalReminder({ ...reminders, times: 5 }, start, 0, null);
		expect(due).not.toBeNull();
		expect(due! <= back).toBe(true);
		// The one sent on return is the first; the second is a spacing after it, not on its old schedule.
		expect(nextApprovalReminder({ ...reminders, times: 5 }, start, 1, back)).toBe(back + 20 * minute);
		expect(nextApprovalReminder({ ...reminders, times: 5 }, start, 1, back)! > back).toBe(true);
	});
});

/** start → pick → set → check → release, with `config` merged into one of them. */
function claiming(change: Partial<Record<'set' | 'check' | 'release', Record<string, unknown>>> = {}): Record<string, unknown> {
	return {
		schema: WORKFLOW_SCHEMA,
		name: 'Claims',
		inputs: [{ key: 'repo', label: 'Repository', type: 'text' }],
		nodes: [
			{ id: 'start', type: 'trigger.manual', config: {}, position: at },
			{ id: 'pick', type: 'session.pick', config: { want: 'shell' }, position: at },
			{ id: 'set', type: 'claim.set', config: { repo: 'acme/app', issue: 'PD-1', branch: 'fix/sort', paths: ['src/**'], stage: 'implement', ...change.set }, position: at },
			{ id: 'check', type: 'claim.check', config: { ...change.check }, position: at },
			{ id: 'release', type: 'claim.release', config: { ...change.release }, position: at },
		],
		edges: [
			{ id: 'e1', from: 'start', to: 'pick', when: 'success' },
			{ id: 'e2', from: 'pick', to: 'set', when: 'success' },
			{ id: 'e3', from: 'set', to: 'check', when: 'clear' },
			{ id: 'e4', from: 'set', to: 'check', when: 'overlap' },
			{ id: 'e5', from: 'check', to: 'release', when: 'success' },
		],
	};
}

describe('[TC-PDFLOW-296] the claim steps work on a picked session and branch on overlap', () => {
	it('[TC-PDFLOW-296] a set and a check branch clear or overlap; a release has only success and failure', () => {
		const parsed = parseWorkflow(claiming());
		expect(parsed.ok ? [] : parsed.issues).toEqual([]);
		const nodes = (parsed as { definition: WorkflowDefinition }).definition.nodes;
		const node = (id: string) => nodes.find((candidate) => candidate.id === id)!;
		expect(edgeConditions(node('set'))).toEqual(['success', 'failure', ...CLAIM_BRANCHES]);
		expect(edgeConditions(node('check'))).toEqual(['success', 'failure', 'clear', 'overlap']);
		expect(edgeConditions(node('release'))).toEqual(['success', 'failure']);
	});

	it('[TC-PDFLOW-296] each names a session pick before it, and a set needs a repository and a stage', () => {
		const alone = claiming();
		(alone.nodes as Record<string, unknown>[]).splice(1, 1);
		(alone.edges as Record<string, unknown>[]).splice(0, 2, { id: 'e1', from: 'start', to: 'set', when: 'success' });
		expect(issuesOf(alone).map((issue) => [issue.code, issue.nodeId])).toEqual([
			['SESSION_REF_REQUIRED', 'set'],
			['SESSION_REF_REQUIRED', 'check'],
			['SESSION_REF_REQUIRED', 'release'],
		]);
		const bare = issuesOf(claiming({ set: { repo: undefined, stage: undefined } })).map((issue) => [issue.code, issue.path]);
		expect(bare).toEqual([['FIELD_REQUIRED', 'nodes[2].config.repo'], ['FIELD_REQUIRED', 'nodes[2].config.stage']]);
		expect(issuesOf(claiming({ set: { stage: 'ship' } })).map((issue) => issue.code)).toEqual(['FIELD_INVALID']);
	});
});

describe('[TC-PDFLOW-297] a claim step\'s plain values are held to the claim rules; templates wait for the run', () => {
	const codes = (value: unknown) => issuesOf(value).map((issue) => [issue.code, issue.path]);

	it('[TC-PDFLOW-297] refuses a remote with a password, a long key or branch, and a pattern outside the dialect', () => {
		expect(codes(claiming({ set: { repo: 'https://x-access-token:abc@github.com/acme/app' } }))).toEqual([['CLAIM_REPO_INVALID', 'nodes[2].config.repo']]);
		expect(codes(claiming({ release: { repo: 'git@github.com:acme/app' } }))).toEqual([['CLAIM_REPO_INVALID', 'nodes[4].config.repo']]);
		expect(codes(claiming({ set: { issue: 'K'.repeat(201) } }))).toEqual([['CLAIM_ISSUE_INVALID', 'nodes[2].config.issue']]);
		expect(codes(claiming({ set: { issue: 'K'.repeat(200), branch: 'b'.repeat(200) } }))).toEqual([]);
		expect(codes(claiming({ set: { branch: 'b'.repeat(201) } }))).toEqual([['CLAIM_BRANCH_INVALID', 'nodes[2].config.branch']]);
		expect(codes(claiming({ set: { paths: ['src/**', '/etc/passwd'] } }))).toEqual([['CLAIM_PATH_INVALID', 'nodes[2].config.paths[1]']]);
		expect(codes(claiming({ check: { repo: 'acme/app', paths: ['a**b'] } }))).toEqual([['CLAIM_PATH_INVALID', 'nodes[3].config.paths[0]']]);
		// The segment bound counts all the patterns together, as a claim does.
		expect(codes(claiming({ set: { paths: Array.from({ length: 50 }, () => Array.from({ length: 11 }, () => 'd').join('/')) } }))).toEqual([['CLAIM_PATHS_TOO_MANY', 'nodes[2].config.paths']]);
	});

	it('[TC-PDFLOW-297] a value with a template is checked once rendered, and a plain pattern beside one still is', () => {
		// Longer than an issue key as written, and not a pattern of the dialect: only rendered they are.
		const long = '{{ inputs.repo }}-{{ inputs.repo }}-{{ inputs.repo }}-{{ inputs.repo }}';
		const templated = claiming({ set: { repo: '{{ inputs.repo }}', issue: `${long}${long}${long}`, branch: `${long}${long}${long}${long}`, paths: ['/{{ inputs.repo }}', 'lib/**'] } });
		expect(codes(templated)).toEqual([]);
		expect(codes(claiming({ set: { paths: ['{{ inputs.repo }}', '../up'] } }))).toEqual([['CLAIM_PATH_INVALID', 'nodes[2].config.paths[1]']]);
	});

	it('[TC-PDFLOW-297] a check compares paths within a repository it names, or the session\'s own claims with neither', () => {
		expect(codes(claiming({ check: { paths: ['src/**'] } }))).toEqual([['CLAIM_PATHS_NEED_REPO', 'nodes[3].config.paths']]);
		expect(codes(claiming({ check: { repo: 'acme/app', paths: ['src/**'] } }))).toEqual([]);
		expect(codes(claiming({ check: {} }))).toEqual([]);
	});
});

describe('[TC-PDFLOW-422] a save checks a literal matches pattern as a run does', () => {
	const check = (right: unknown, op = 'matches') => {
		const raw = lab();
		(raw.nodes as Array<Record<string, unknown>>).push({ id: 'cond', type: 'condition', config: { left: '{{ nodes.tests.output.stdout }}', op, right }, position: at });
		(raw.edges as Array<Record<string, unknown>>).push({ id: 'e9', from: 'tests', to: 'cond', when: 'success' });
		return issuesOf(raw).map((issue) => `${issue.code} ${issue.path}`);
	};

	it('refuses a literal pattern that is too long or not an expression, with the code the run uses', () => {
		expect(check('^ok$')).toEqual([]);
		expect(check('x'.repeat(256))).toEqual([]);
		expect(check('x'.repeat(257))).toEqual(['BAD_PATTERN nodes[8].config.right']);
		expect(check('(')).toEqual(['BAD_PATTERN nodes[8].config.right']);
		expect(check('a{2,1}')).toEqual(['BAD_PATTERN nodes[8].config.right']);
	});

	it('refuses nothing that works today: a template, another operator, a pattern the engine accepts', () => {
		// Only the author knows what a template renders to; the run checks it.
		expect(check('{{ inputs.issue }}')).toEqual([]);
		expect(check('(', 'contains')).toEqual([]);
		expect(check('x'.repeat(300), 'eq')).toEqual([]);
		for (const pattern of ['\\d+', '(?<=a)b', '[a-z]+@[a-z]+\\.com', '\\u{1F600}', '(a+)+$', '.*.*x', '^$']) expect(check(pattern), pattern).toEqual([]);
		// Compiling matches nothing: a pattern that never finishes still saves; the run is what stops it.
		const started = performance.now();
		expect(check('(a+)+$')).toEqual([]);
		expect(performance.now() - started).toBeLessThan(500);
	});
});

describe('[TC-PDFLOW-378] a notify step holds a key back for a minimum interval', () => {
	const notifying = (config: Record<string, unknown>): string[] => {
		const definition = mutate((d) => {
			d.nodes.push({ id: 'tell', type: 'notify', config: { title: 'Waiting', ...config }, position: at });
			d.edges.push({ id: 'e9', from: 'done', to: 'tell', when: 'success' });
		});
		return issuesOf(definition).map((issue) => `${issue.code} ${issue.path}`);
	};

	it('takes both a key and an interval, or neither', () => {
		expect(notifying({})).toEqual([]);
		expect(notifying({ key: 'waiting', minIntervalMinutes: 360 })).toEqual([]);
		expect(notifying({ key: 'waiting' })).toEqual(['NOTIFY_HOLD_INCOMPLETE nodes[8].config.minIntervalMinutes']);
		expect(notifying({ minIntervalMinutes: 5 })).toEqual(['NOTIFY_HOLD_INCOMPLETE nodes[8].config.key']);
	});

	it('[TC-PDFLOW-519] lets only the message and title of a keyed notify name notify.held, and never its key', () => {
		const held = '{{ notify.held }}';
		expect(notifying({ key: 'k', minIntervalMinutes: 5, title: `Held ${held}`, message: held })).toEqual([]);
		expect(notifying({ key: held, minIntervalMinutes: 5 })).toEqual(['TEMPLATE_NOTIFY_OUTSIDE nodes[8].config.key']);
		// A step that holds nothing never has a count, so naming it fails at save and not when the run gets there.
		expect(notifying({ title: held })).toEqual(['TEMPLATE_NOTIFY_OUTSIDE nodes[8].config.title']);
		const elsewhere = mutate((d) => {
			d.nodes.push({ id: 'tell', type: 'notify', config: { title: 'Waiting' }, position: at });
			d.nodes.push({ id: 'wait', type: 'condition', config: { left: held, op: 'exists' }, position: at });
			d.edges.push({ id: 'e9', from: 'done', to: 'tell', when: 'success' });
			d.edges.push({ id: 'e10', from: 'tell', to: 'wait', when: 'success' });
		});
		expect(issuesOf(elsewhere).map((issue) => issue.code)).toContain('TEMPLATE_NOTIFY_OUTSIDE');
	});

	it('keeps the interval between a minute and thirty days and the key to 200 characters', () => {
		expect(notifying({ key: 'k', minIntervalMinutes: 0 })).toEqual(['FIELD_INVALID nodes[8].config.minIntervalMinutes']);
		expect(notifying({ key: 'k', minIntervalMinutes: APPROVAL_MINUTES_MAX + 1 })).toEqual(['FIELD_INVALID nodes[8].config.minIntervalMinutes']);
		expect(notifying({ key: 'k', minIntervalMinutes: APPROVAL_MINUTES_MAX })).toEqual([]);
		expect(notifying({ key: 'k'.repeat(201), minIntervalMinutes: 5 })).toEqual(['FIELD_INVALID nodes[8].config.key']);
	});

	it('names the number held back as notify.held and nothing else under notify', () => {
		expect(notifying({ key: 'k', minIntervalMinutes: 5, message: 'Held: {{ notify.held }}' })).toEqual([]);
		expect(notifying({ key: 'k', minIntervalMinutes: 5, message: '{{ notify.sent }}' })).toEqual(['TEMPLATE_SYNTAX nodes[8].config.message']);
		expect(notifying({ key: 'k', minIntervalMinutes: 5, message: '{{ notify }}' })).toEqual(['TEMPLATE_SYNTAX nodes[8].config.message']);
		expect(renderTemplate('{{ notify.held }}', { inputs: {}, trigger: {}, nodes: {}, notify: { held: 4 } })).toEqual({ ok: true, value: '4', emptyParts: 0 });
	});
});
