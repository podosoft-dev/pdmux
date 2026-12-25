import { describe, expect, it } from 'vitest';
import { connectionRequestUrl, connectionTarget, httpConnectionProblems, ISSUE_TRACKER_METHODS, keepsMailPassword, parseIssueKey, sameAddress, type HttpConnectionInput } from '../src/index.js';

const base: HttpConnectionInput = { name: 'tracker', baseUrl: 'https://tracker.example/api/v2/', methods: ['GET', 'POST'], headers: [{ name: 'Authorization', value: 'Bearer x' }], internal: false };
const codes = (input: Partial<HttpConnectionInput>, saved: string[] = []): string[] => httpConnectionProblems({ ...base, ...input }, saved).map((problem) => `${problem.field} ${problem.code}`);

describe('HTTP connections', () => {
	it('[TC-PDMCP-199] two spellings of one address are the same, and another host, port, path or scheme is not', () => {
		const home = 'https://tracker.example/api';
		for (const same of ['https://tracker.example/api/', 'https://TRACKER.example:443/api', ' HTTPS://tracker.example/api// ']) expect([same, sameAddress(home, same)]).toEqual([same, true]);
		for (const other of ['https://elsewhere.example/api', 'https://tracker.example:8443/api', 'https://tracker.example', 'https://tracker.example/API', 'http://tracker.example/api', '']) expect([other, sameAddress(home, other)]).toEqual([other, false]);
		// What is not a plain address is compared as it is written: a sign-in or a query is part of where it goes.
		expect(sameAddress('https://ntfy.example?up=1', 'https://ntfy.example?up=1')).toBe(true);
		for (const other of ['https://ntfy.example', 'https://ntfy.example?up=2']) expect(sameAddress('https://ntfy.example?up=1', other)).toBe(false);
		expect(sameAddress('https://a@ntfy.example', 'https://ntfy.example')).toBe(false);
	});

	it('[TC-PDMCP-201] an address of many slashes takes a time that follows its length', () => {
		// Measured alone: under 5 ms. Matching the slashes at the end took seconds.
		const long = `https://ntfy.example/${'/'.repeat(100_000)}x`;
		const started = performance.now();
		expect([sameAddress(long, `${long}/`), sameAddress(long, 'https://ntfy.example/')]).toEqual([true, false]);
		expect(performance.now() - started).toBeLessThan(500);
	});

	it('[TC-PDMCP-203] knows one mail server however its name is written', () => {
		const home = { host: 'mail.example', port: 587, secure: false };
		for (const host of ['mail.example', 'MAIL.example', ' mail.example ']) expect([host, keepsMailPassword(home, { ...home, host })]).toEqual([host, true]);
		for (const other of [{ host: 'mail.example', port: 25 }, { host: 'mail.example.net', port: 587 }, { host: '', port: 587 }]) expect([other, keepsMailPassword(home, { ...home, ...other })]).toEqual([other, false]);
	});

	it('[TC-PDMCP-341] a mail password stays when TLS is turned on, and not when it is turned off', () => {
		const at = (secure: boolean) => ({ host: 'mail.example', port: 465, secure });
		expect([keepsMailPassword(at(true), at(true)), keepsMailPassword(at(false), at(true)), keepsMailPassword(at(true), at(false))]).toEqual([true, true, false]);
	});

	it('[TC-PDFLOW-030] a connection is a name, an https base URL, methods and named headers', () => {
		expect(codes({})).toEqual([]);
		expect(connectionTarget(base.baseUrl)).toEqual({ origin: 'https://tracker.example', basePath: '/api/v2' });
		expect(codes({ name: 'Tracker!' })).toEqual(['name CONNECTION_NAME_INVALID']);
		// A dot segment in a base URL is resolved the way every client resolves it, not kept.
		expect(connectionTarget('https://x.example/a/../b/')).toEqual({ origin: 'https://x.example', basePath: '/b' });
		for (const baseUrl of ['ftp://x.example', 'https://user:pw@x.example', 'https://x.example/?q=1', 'https://x.example/#a', 'not a url']) {
			expect(codes({ baseUrl })).toEqual(['baseUrl CONNECTION_URL_INVALID']);
		}
		// Secret headers do not cross the internet in the clear; an internal connection may use http.
		expect(codes({ baseUrl: 'http://tracker.example' })).toEqual(['baseUrl CONNECTION_URL_INSECURE']);
		expect(codes({ baseUrl: 'http://10.0.0.5:8080', internal: true })).toEqual([]);
		expect(codes({ methods: [] })).toEqual(['methods CONNECTION_METHODS_INVALID']);
		expect(codes({ methods: ['GET', 'TRACE'] })).toEqual(['methods CONNECTION_METHODS_INVALID']);
		expect(codes({ headers: [{ name: 'Host', value: 'evil.example' }] })).toEqual(['headers CONNECTION_HEADER_RESERVED']);
		expect(codes({ headers: [{ name: 'X-Key', value: 'a\r\nX-Other: b' }] })).toEqual(['headers CONNECTION_HEADERS_INVALID']);
		expect(codes({ headers: [{ name: 'X-Key', value: '1' }, { name: 'x-key', value: '2' }] })).toEqual(['headers CONNECTION_HEADERS_INVALID']);
		// An edit may keep a saved value by naming the header without one, and only a saved one.
		expect(codes({ headers: [{ name: 'Authorization' }] }, ['authorization'])).toEqual([]);
		expect(codes({ headers: [{ name: 'X-New' }] }, ['authorization'])).toEqual(['headers CONNECTION_HEADER_VALUE_REQUIRED']);
	});

	it('[TC-PDFLOW-030] a request stays under the connection: no other origin, no climbing out of the base path', () => {
		const target = { origin: 'https://tracker.example', basePath: '/api/v2' };
		const ok = connectionRequestUrl(target, '/issues/42?state=open');
		expect(ok.ok && ok.url.href).toBe('https://tracker.example/api/v2/issues/42?state=open');
		const refused = (path: string): string => {
			const result = connectionRequestUrl(target, path);
			return result.ok ? `ok ${result.url.href}` : result.code;
		};
		expect(refused('//evil.example/x')).toBe('HTTP_PATH_INVALID');
		expect(refused('/../admin')).toBe('HTTP_PATH_INVALID');
		expect(refused('/%2e%2e/admin')).toBe('HTTP_PATH_INVALID');
		expect(refused('/a/%2E%2E%2Fadmin')).toBe('HTTP_PATH_INVALID');
		expect(refused('/a\\..\\b')).toBe('HTTP_PATH_INVALID');
		expect(refused('/a b')).toBe('HTTP_PATH_INVALID');
		expect(refused('/a#frag')).toBe('HTTP_PATH_INVALID');
		expect(refused('relative')).toBe('HTTP_PATH_INVALID');
		// An encoded slash or @ stays inside the path: the host is the connection's.
		expect(refused('/%40evil.example%2Fx')).toBe('ok https://tracker.example/api/v2/%40evil.example%2Fx');
		const root = { origin: 'http://10.0.0.5:8080', basePath: '' };
		const rooted = connectionRequestUrl(root, '/hook');
		expect(rooted.ok && rooted.url.href).toBe('http://10.0.0.5:8080/hook');
		// The last check holds whatever the earlier ones miss: a URL that resolves elsewhere is refused.
		expect(connectionRequestUrl({ origin: 'https://tracker.example', basePath: '//elsewhere.example' }, '/x')).toMatchObject({ ok: false, code: 'HTTP_ORIGIN_MISMATCH' });
	});

	it('[TC-PDFLOW-032] a tracker connection says which tracker it reaches and allows every method its nodes use', () => {
		const github: Partial<HttpConnectionInput> = { kind: 'github', baseUrl: 'https://api.github.com', methods: [...ISSUE_TRACKER_METHODS.github] };
		expect(codes(github)).toEqual([]);
		// Without DELETE a label could be added and never taken off again.
		expect(codes({ ...github, methods: ['GET', 'POST', 'PATCH'] })).toEqual(['methods CONNECTION_METHODS_TRACKER']);
		expect(codes({ ...github, deployment: 'cloud' })).toEqual(['deployment CONNECTION_SETTING_UNUSED']);
		const jira: Partial<HttpConnectionInput> = { kind: 'jira', baseUrl: 'https://acme.atlassian.net', methods: [...ISSUE_TRACKER_METHODS.jira], deployment: 'cloud' };
		expect(codes(jira)).toEqual([]);
		expect(codes({ ...jira, deployment: null })).toEqual(['deployment CONNECTION_DEPLOYMENT_REQUIRED']);
		// A scoped token goes through Atlassian's gateway, so the site a person opens is said apart.
		expect(codes({ ...jira, baseUrl: 'https://api.atlassian.com/ex/jira/0b9d1c2e-0000-4000-8000-000000000000', siteUrl: 'https://acme.atlassian.net' })).toEqual([]);
		expect(codes({ ...jira, siteUrl: 'http://acme.atlassian.net' })).toEqual(['siteUrl CONNECTION_SITE_URL_INVALID']);
		expect(codes({ ...jira, siteUrl: 'javascript:alert(1)' })).toEqual(['siteUrl CONNECTION_SITE_URL_INVALID']);
		expect(codes({ kind: 'gitlab' as HttpConnectionInput['kind'] })).toEqual(['kind CONNECTION_KIND_INVALID']);
		// A plain connection is what it was: kind absent is `http`.
		expect(codes({ kind: 'http' })).toEqual([]);

		expect(parseIssueKey('github', 'acme/app#42')).toEqual({ kind: 'github', owner: 'acme', repo: 'app', number: 42 });
		expect(parseIssueKey('jira', 'OPS-7')).toEqual({ kind: 'jira', key: 'OPS-7' });
		for (const key of ['acme/app#0', 'acme/../x#1', 'acme/app', 'OPS-7']) expect(parseIssueKey('github', key)).toBeNull();
		for (const key of ['ops-7', 'OPS-0', 'OPS', 'acme/app#1']) expect(parseIssueKey('jira', key)).toBeNull();
	});
});
