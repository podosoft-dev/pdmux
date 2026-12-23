import { describe, expect, it } from 'vitest';
import { issueProjects, parseWorkflow, projectOfIssueKey, WORKFLOW_SCHEMA } from '../src/index.js';

/** `issue.find`'s `projects`, as a definition that is saved may write it and as a run reads it. */

type Row = Record<string, unknown>;
const at = { x: 0, y: 0 };
const document = (config: Row) => ({
	schema: WORKFLOW_SCHEMA,
	name: 'Find',
	inputs: [],
	nodes: [
		{ id: 'start', type: 'trigger.manual', config: {}, position: at },
		{ id: 'find', type: 'issue.find', config: { connection: 'github', ...config }, position: at },
	],
	edges: [{ id: 'e1', from: 'start', to: 'find', when: 'success' }],
});
const refusals = (config: Row, stored = false): string[] => {
	const parsed = parseWorkflow(document(config), { stored });
	return parsed.ok ? [] : parsed.issues.map((issue) => `${issue.code} ${issue.path.replace('nodes[1].config.', '')}`);
};
const app = { project: 'acme/app', base: 'main' };
const rows = (count: number): Row[] => Array.from({ length: count }, (_, n) => ({ project: `acme/r${n}`, base: 'main' }));

describe('[TC-PDAUTO-746] a list of repositories that cannot be gone round is refused', () => {
	it('[TC-PDAUTO-746] takes 1 to 50, on GitHub and on Jira', () => {
		expect(refusals({ projects: [app] })).toEqual([]);
		expect(refusals({ projects: rows(50) })).toEqual([]);
		expect(refusals({ projects: [{ project: 'OPS', base: 'release/1.x', check: 'make test\nmake lint', land: 'base', enabled: false }] })).toEqual([]);
	});

	it('[TC-PDAUTO-746] refuses none, 51, one twice whatever its case, and a project beside the list', () => {
		expect(refusals({ projects: [] })).toEqual(['ISSUE_PROJECTS_EMPTY projects']);
		expect(refusals({ projects: rows(51) })).toEqual(['ISSUE_PROJECTS_TOO_MANY projects']);
		const many = parseWorkflow(document({ projects: rows(51) }));
		expect(many.ok ? null : many.issues[0]?.over).toEqual({ count: 51, limit: 50 });
		expect(refusals({ projects: [app, { ...app, project: 'acme/site' }, { ...app, project: 'Acme/APP', enabled: false }] })).toEqual(['ISSUE_PROJECT_DUPLICATE projects[2].project']);
		expect(refusals({ project: 'acme/app', projects: [app] })).toEqual(['ISSUE_PROJECT_TWICE projects']);
	});

	it('[TC-PDAUTO-746] names the row and the part that is wrong', () => {
		expect(refusals({ projects: 'acme/app' })).toEqual(['FIELD_INVALID projects']);
		expect(refusals({ projects: [app, 'acme/site'] })).toEqual(['FIELD_INVALID projects[1]']);
		expect(refusals({ projects: [{}] })).toEqual(['FIELD_REQUIRED projects[0].project', 'FIELD_REQUIRED projects[0].base']);
		expect(refusals({ projects: [{ ...app, branch: 'x' }] })).toEqual(['UNKNOWN_FIELD projects[0].branch']);
		for (const project of ['app', 'acme/..', 'acme/app/x', '{{ inputs.repo }}', 3]) expect(refusals({ projects: [{ ...app, project }] }), String(project)).toEqual(['FIELD_INVALID projects[0].project']);
		for (const base of ['', ' main', 'a b', '-x', 'a..b', 'a/', 'x.lock', '{{ inputs.base }}', 'a~1', 'b'.repeat(201)]) expect(refusals({ projects: [{ ...app, base }] }), base).toEqual(['FIELD_INVALID projects[0].base']);
		expect(refusals({ projects: [{ ...app, land: 'main', enabled: 'yes' }] })).toEqual(['FIELD_INVALID projects[0].land', 'FIELD_INVALID projects[0].enabled']);
	});

	it('[TC-PDAUTO-746] counts a check in whole characters', () => {
		expect(refusals({ projects: [{ ...app, check: '🙂'.repeat(1_000) }] })).toEqual([]);
		expect(refusals({ projects: [{ ...app, check: '🙂'.repeat(1_001) }] })).toEqual(['FIELD_INVALID projects[0].check']);
		expect(refusals({ projects: [{ ...app, check: 'a\u0000b' }] })).toEqual(['FIELD_INVALID projects[0].check']);
	});
});

describe('[TC-PDAUTO-753] land base needs a check', () => {
	it('[TC-PDAUTO-753] refuses it without one, with an empty one and with one of only spaces, switched off or not', () => {
		for (const check of [{}, { check: '' }, { check: ' \t\n ' }]) {
			expect(refusals({ projects: [{ ...app, land: 'base', ...check }] })).toEqual(['ISSUE_PROJECT_CHECK_REQUIRED projects[0].check']);
			expect(refusals({ projects: [{ ...app, land: 'base', enabled: false, ...check }] })).toEqual(['ISSUE_PROJECT_CHECK_REQUIRED projects[0].check']);
			expect(refusals({ projects: [{ ...app, land: 'pr', ...check }] })).toEqual([]);
			expect(refusals({ projects: [{ ...app, ...check }] })).toEqual([]);
		}
	});
});

describe('[TC-PDAUTO-754] land that is not written follows the check', () => {
	it('[TC-PDAUTO-754] base with a check, pr without one, and what is written wins', () => {
		const land = (row: Row) => issueProjects({ projects: [{ ...app, ...row }] })?.[0];
		expect(land({ check: 'make test' })).toEqual({ project: 'acme/app', base: 'main', check: 'make test', land: 'base', enabled: true });
		expect(land({})).toEqual({ project: 'acme/app', base: 'main', check: '', land: 'pr', enabled: true });
		expect(land({ check: '  ' })).toMatchObject({ check: '', land: 'pr' });
		expect(land({ check: 'make test', land: 'pr', enabled: false })).toMatchObject({ land: 'pr', enabled: false });
	});
});

describe('[TC-PDAUTO-780] what was saved stays what was saved', () => {
	it('[TC-PDAUTO-780] a definition without the list is read, saved again and exported without it', () => {
		for (const config of [{ project: 'acme/app', labels: ['ready'], skip: { held: 'any' } }, { jql: 'project = OPS' }]) {
			const written = document(config);
			for (const stored of [true, false]) {
				const parsed = parseWorkflow(structuredClone(written), { stored });
				expect(parsed.ok && parsed.definition.nodes[1]?.config).toEqual({ connection: 'github', ...config });
			}
			expect(issueProjects(config)).toBeNull();
		}
	});

	it('[TC-PDAUTO-780] a list is kept as written: no default is filled in', () => {
		const projects = [{ project: 'acme/app', base: 'main', check: 'make test' }, { project: 'acme/site', base: 'main' }];
		const parsed = parseWorkflow(document({ projects }));
		expect(parsed.ok && parsed.definition.nodes[1]?.config.projects).toEqual(projects);
	});
});

describe('[TC-PDAUTO-747] the repository an issue belongs to', () => {
	it('[TC-PDAUTO-747] is read off its key', () => {
		expect(['acme/app-2#12', 'OPS-7', 'A_B-1'].map(projectOfIssueKey)).toEqual(['acme/app-2', 'OPS', 'A_B']);
	});
});
