import { describe, expect, it } from 'vitest';
import { connectionRequestUrl, connectionTarget, httpConnectionProblems, type HttpConnectionInput } from '../src/index.js';

const base: HttpConnectionInput = { name: 'tracker', baseUrl: 'https://tracker.example/api/v2/', methods: ['GET', 'POST'], headers: [{ name: 'Authorization', value: 'Bearer x' }], internal: false };
const codes = (input: Partial<HttpConnectionInput>, saved: string[] = []): string[] => httpConnectionProblems({ ...base, ...input }, saved).map((problem) => `${problem.field} ${problem.code}`);

describe('HTTP connections', () => {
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
});
