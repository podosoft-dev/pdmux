import { describe, expect, it } from 'vitest';
import { planHostCredentials, type HostCredentialTarget, type PlannedCredential } from '../src/index.js';

const credential = (id: string, slot: string, targets: HostCredentialTarget[], kind: PlannedCredential['kind'] = 'env'): PlannedCredential => ({ id, name: id, kind, target: slot, targets });
const host = (id: string, tags: string[] = [], eligible = true) => ({ id, tags, eligible });
const tag = (name: string): HostCredentialTarget => ({ tag: name });
/** `credential outcome` for each host. */
const planned = (credentials: PlannedCredential[], hosts: ReturnType<typeof host>[]) =>
	Object.fromEntries([...planHostCredentials(credentials, hosts)].map(([id, list]) => [id, list.map((entry) => `${entry.credentialId} ${entry.outcome}`).sort()]));

describe('host credentials: which host gets what', () => {
	it('[TC-PDHOST-092] a tag covers every host that has it, compared exactly, and a shared computer gets none', () => {
		const list = [credential('a', 'A', [tag('build'), tag('ci')]), credential('b', 'B', [{ hostId: 'h4' }]), credential('c', 'C', [])];
		expect(planned(list, [host('h1', ['build']), host('h2', ['ci', 'build']), host('h3', ['Build', 'builder']), host('h4'), host('h5', ['build'], false)])).toEqual({
			h1: ['a deliver'], h2: ['a deliver'], h3: [], h4: ['b deliver'], h5: [],
		});
	});

	it('[TC-PDHOST-093] the one assigned to the host itself wins over a tag; among equals none is delivered', () => {
		const direct = { hostId: 'h1' };
		const one = (list: PlannedCredential[]) => planned(list, [host('h1', ['x', 'y'])]).h1;
		expect(one([credential('a', 'A', [tag('x')]), credential('b', 'A', [direct])])).toEqual(['a overridden', 'b deliver']);
		expect(one([credential('a', 'A', [tag('x')]), credential('b', 'A', [tag('y')])])).toEqual(['a conflict', 'b conflict']);
		expect(one([credential('a', 'A', [direct]), credential('b', 'A', [direct]), credential('c', 'A', [tag('x')])])).toEqual(['a conflict', 'b conflict', 'c overridden']);
		// Assigned both ways, it is assigned to the host.
		expect(one([credential('a', 'A', [tag('x'), direct]), credential('b', 'A', [tag('y')])])).toEqual(['a deliver', 'b overridden']);
		// On a host that has only one of the two tags there is nothing to settle.
		expect(planned([credential('a', 'A', [tag('x')]), credential('b', 'A', [tag('y')])], [host('h1', ['x'])]).h1).toEqual(['a deliver']);
	});

	it('[TC-PDHOST-093] the same file, in any case, and two sign-ins of one program clash; different kinds do not', () => {
		const clash = (a: [string, PlannedCredential['kind']], b: [string, PlannedCredential['kind']]) =>
			planned([credential('a', a[0], [tag('x')], a[1]), credential('b', b[0], [tag('x')], b[1])], [host('h1', ['x'])]).h1?.[0] === 'a conflict';
		expect(clash(['.netrc', 'file'], ['.NETRC', 'file'])).toBe(true);
		expect(clash(['codex-api-key', 'login'], ['codex-access-token', 'login'])).toBe(true);
		expect(clash(['codex-api-key', 'login'], ['gh-token', 'login'])).toBe(false);
		expect(clash(['A', 'env'], ['A', 'file'])).toBe(false);
		// Without a path each is a file under its own name.
		expect(clash(['', 'file'], ['', 'file'])).toBe(false);
	});
});
