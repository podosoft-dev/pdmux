import { describe, expect, it } from 'vitest';
import { connectionAddressCheck, secretHeaderValue, serviceAt } from '../src/index.js';

describe('a header value a person entered', () => {
	it('[TC-PDMCP-539] gets Bearer in front once, and is otherwise sent as it was entered', () => {
		for (const [entered, format, value] of [
			['tk_1', 'bearer', 'Bearer tk_1'],
			['  tk_1\t', 'bearer', 'Bearer tk_1'],
			['Bearer tk_1', 'bearer', 'Bearer tk_1'],
			['bearer   tk_1', 'bearer', 'Bearer tk_1'],
			['bearer_like_token', 'bearer', 'Bearer bearer_like_token'],
			['Basic YTpi', 'raw', 'Basic YTpi'],
			['tk_1', 'raw', 'tk_1'],
			['caf\u00e9', 'raw', 'caf\u00e9'],
		] as const) {
			expect([entered, format, secretHeaderValue(entered, format, 64)]).toEqual([entered, format, { ok: true, value }]);
		}
	});

	it('[TC-PDMCP-539] is refused with what is wrong with it and nothing of itself', () => {
		for (const [entered, format, problem] of [
			['', 'raw', 'empty'],
			['Bearer ', 'bearer', 'empty'],
			['bearer', 'bearer', 'empty'],
			['tk_1\n', 'raw', 'line-break'],
			['tk\r1', 'bearer', 'line-break'],
			['tk\u00001', 'raw', 'characters'],
			['tk\u200b1', 'raw', 'characters'],
			['\u{1f511}', 'raw', 'characters'],
			['a'.repeat(65), 'raw', 'too-long'],
			['a'.repeat(58), 'bearer', 'too-long'],
		] as const) {
			expect([entered, format, secretHeaderValue(entered, format, 64)]).toEqual([entered, format, { ok: false, problem }]);
		}
		expect(secretHeaderValue('a'.repeat(57), 'bearer', 64).ok).toBe(true);
	});
});

describe('whether an address is the service’s own', () => {
	it('[TC-PDMCP-535] counts the whole address, and says nothing where nothing is known', () => {
		for (const [kind, deployment, address, said] of [
			['github', null, 'https://api.github.com', 'official'],
			['github', null, 'https://api.github.com/', 'official'],
			['github', null, 'https://api.github.com:8443', 'not-official'],
			['github', null, 'https://api.github.com/proxy', 'not-official'],
			['github', null, 'http://api.github.com', 'not-official'],
			['github', null, 'https://api.github.com.example', 'not-official'],
			['github', null, 'https://git.example/api/v3', 'not-official'],
			['jira', 'cloud', 'https://acme.atlassian.net', 'official'],
			['jira', 'cloud', 'https://acme.atlassian.net/x', 'not-official'],
			['jira', 'cloud', 'https://a.b.atlassian.net', 'not-official'],
			['jira', 'cloud', 'https://atlassian.net', 'not-official'],
			['jira', 'cloud', 'https://acme.atlassian.net.example', 'not-official'],
			['jira', 'cloud', 'https://api.atlassian.com/ex/jira/123', 'official'],
			['jira', 'cloud', 'https://api.atlassian.com/ex/confluence/123', 'not-official'],
			['jira', 'cloud', 'nonsense', 'not-official'],
			['jira', 'datacenter', 'https://jira.example', 'unknown'],
			// By the address: whoever made the connection chose its kind.
			['http', null, 'https://api.github.com', 'official'],
			['http', null, 'https://acme.atlassian.net', 'official'],
			['jira', 'datacenter', 'https://acme.atlassian.net', 'official'],
			['http', null, 'https://api.github.com/proxy', 'unknown'],
			['http', null, 'https://tracker.example', 'unknown'],
			['github', null, 'https://acme.atlassian.net', 'not-official'],
			['jira', 'cloud', 'https://api.github.com', 'not-official'],
		] as const) {
			expect([kind, address, connectionAddressCheck(kind, deployment, address)]).toEqual([kind, address, said]);
		}
	});

	it('[TC-PDMCP-559] knows the service by the host alone, on any port and path and with a last dot', () => {
		for (const [address, service] of [
			['https://api.github.com', 'GitHub'],
			['https://API.GitHub.com.:443/repos', 'GitHub'],
			['http://api.github.com:8080', 'GitHub'],
			['https://acme.atlassian.net', 'Jira Cloud'],
			['https://a.b.atlassian.net./x', 'Jira Cloud'],
			['https://api.atlassian.com/ex/jira/123', 'Jira Cloud'],
			['https://github.example', null],
			['https://api.github.com.example', null],
			['https://notatlassian.net', null],
			['nonsense', null],
		] as const) {
			expect([address, serviceAt(address)]).toEqual([address, service]);
		}
	});
});
