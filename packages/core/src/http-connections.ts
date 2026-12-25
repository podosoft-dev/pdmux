/**
 * Named HTTP connections: where a workflow's `http.request` may go.
 *
 * ⚠ THE CONNECTION DECIDES THE ORIGIN, NOT THE WORKFLOW. A fleet administrator writes the
 * base URL, the secret headers and the methods once; a definition names the connection
 * and supplies a path. Everything a template fills in is encoded (`renderTemplate`'s
 * `encode`) and the URL that results is checked again here, so no value a webhook sent
 * can turn a call to the tracker into a call somewhere else.
 *
 * One validator for the settings form and the server, as for AI programs.
 */
import { HTTP_CONNECTION_KINDS, ISSUE_TRACKER_METHODS, isIssueTrackerKind, JIRA_DEPLOYMENTS, type HttpConnectionKind, type JiraDeployment } from './issue-tracker.js';
import { CONNECTION_NAME_PATTERN, WORKFLOW_HTTP_METHODS } from './workflow-definition.js';

export const HTTP_CONNECTION_LIMITS = { connections: 32, baseUrl: 2_048, headers: 16, headerName: 64, headerValue: 4_096 } as const;

/** A header name as RFC 9110 spells a token. */
const HEADER_NAME_PATTERN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
/**
 * Headers the request itself owns. A connection setting `Host` would undo the origin it
 * pins; the framing ones would let a value split the request.
 */
const RESERVED_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'upgrade', 'te', 'trailer', 'keep-alive', 'expect', 'proxy-authorization', 'proxy-connection']);

export interface HttpConnectionHeaderInput {
	name: string;
	/** Absent on an edit: keep the value saved under this name, while the base URL stays the same (`sameAddress`). */
	value?: string;
}

export interface HttpConnectionInput {
	name: string;
	baseUrl: string;
	methods: readonly string[];
	headers: readonly HttpConnectionHeaderInput[];
	/** May reach private and loopback addresses. Only a fleet administrator sets it. */
	internal: boolean;
	/** What it reaches: `http` (the default) for `http.request` only, or an issue tracker the `issue.*` nodes speak to. */
	kind?: HttpConnectionKind;
	/** Jira only: Cloud (REST v3) or Data Center (REST v2). */
	deployment?: JiraDeployment | null;
	/**
	 * Jira only, optional: the site a person opens, for issue links. Needed when the base
	 * URL is Atlassian's API gateway (`https://api.atlassian.com/ex/jira/<cloud id>`), which
	 * a scoped API token has to use; with the site itself as the base URL it is the same.
	 */
	siteUrl?: string | null;
}

export interface HttpConnectionProblem {
	field: 'name' | 'baseUrl' | 'methods' | 'headers' | 'kind' | 'deployment' | 'siteUrl';
	code: string;
}

/** A base URL taken apart: what requests are pinned to. */
export interface ConnectionTarget {
	/** `https://host:port`, as `URL.origin` writes it. */
	origin: string;
	/** The path every request starts under, without a trailing slash; `''` for the root. */
	basePath: string;
}

/** A connection's base URL as an origin and a path, or null when it is not one. */
export function connectionTarget(baseUrl: string): ConnectionTarget | null {
	let url: URL;
	try {
		url = new URL(baseUrl);
	} catch {
		return null;
	}
	if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
	if (url.username || url.password || url.search || url.hash || url.hostname === '') return null;
	// Counted, not matched: `/\/+$/` takes quadratic time over many slashes that are not at the end.
	const path = url.pathname;
	let end = path.length;
	while (path[end - 1] === '/') end--;
	const basePath = path.slice(0, end);
	if (basePath.split('/').some((segment) => segment === '..' || segment === '.')) return null;
	return { origin: url.origin, basePath };
}

/**
 * Whether two addresses are one: the same scheme, host, port and path, however they are written.
 *
 * ⚠ A STORED SECRET GOES ONLY TO THE ADDRESS IT WAS ENTERED FOR. Whoever may change the address
 * could otherwise have the secret sent to a server of their own, without ever reading it. So a
 * change of address asks for the secret again, and this says what a change is. The whole address
 * counts, not the host alone: some services keep their customers apart by path.
 */
export function sameAddress(one: string, other: string): boolean {
	const [a, b] = [connectionTarget(one.trim()), connectionTarget(other.trim())];
	if (!a || !b) return one.trim() === other.trim();
	return a.origin === b.origin && a.basePath === b.basePath;
}

export interface MailServer {
	host: string;
	port: number;
	/** TLS from the first byte. Without it the password may cross the network readable. */
	secure: boolean;
}

/**
 * Whether the stored mail password may stay when the settings go from one server to another, for the same
 * reason: the same host, whatever its letter case, the same port, and TLS not turned off. Without TLS a
 * server that offers no STARTTLS is sent the password in the clear. Turning TLS on keeps it.
 */
export function keepsMailPassword(from: MailServer, to: MailServer): boolean {
	return from.host.trim().toLowerCase() === to.host.trim().toLowerCase() && from.port === to.port && (to.secure || !from.secure);
}

/**
 * What is wrong with a connection, by field. A plain `http://` base URL is refused unless
 * the connection is internal: its secret headers would cross the internet readable.
 *
 * `saved` names the headers whose saved value may be kept: none once the base URL changes.
 */
export function httpConnectionProblems(input: HttpConnectionInput, saved: readonly string[] = []): HttpConnectionProblem[] {
	const problems: HttpConnectionProblem[] = [];
	if (!CONNECTION_NAME_PATTERN.test(input.name)) problems.push({ field: 'name', code: 'CONNECTION_NAME_INVALID' });
	const target = input.baseUrl.length <= HTTP_CONNECTION_LIMITS.baseUrl ? connectionTarget(input.baseUrl) : null;
	if (!target) problems.push({ field: 'baseUrl', code: 'CONNECTION_URL_INVALID' });
	else if (target.origin.startsWith('http:') && !input.internal) problems.push({ field: 'baseUrl', code: 'CONNECTION_URL_INSECURE' });
	const methods = new Set(input.methods);
	if (methods.size === 0 || methods.size !== input.methods.length || [...methods].some((method) => !(WORKFLOW_HTTP_METHODS as readonly string[]).includes(method))) {
		problems.push({ field: 'methods', code: 'CONNECTION_METHODS_INVALID' });
	}
	problems.push(...trackerProblems(input));
	const names = new Set<string>();
	const keep = new Set(saved.map((name) => name.toLowerCase()));
	if (input.headers.length > HTTP_CONNECTION_LIMITS.headers) problems.push({ field: 'headers', code: 'CONNECTION_HEADERS_INVALID' });
	for (const header of input.headers) {
		const lower = header.name.toLowerCase();
		if (header.name.length === 0 || header.name.length > HTTP_CONNECTION_LIMITS.headerName || !HEADER_NAME_PATTERN.test(header.name) || names.has(lower)) {
			problems.push({ field: 'headers', code: 'CONNECTION_HEADERS_INVALID' });
		} else if (RESERVED_HEADERS.has(lower)) {
			problems.push({ field: 'headers', code: 'CONNECTION_HEADER_RESERVED' });
		} else if (header.value === undefined ? !keep.has(lower) : header.value.length > HTTP_CONNECTION_LIMITS.headerValue || /[\r\n\0]/.test(header.value)) {
			problems.push({ field: 'headers', code: header.value === undefined ? 'CONNECTION_HEADER_VALUE_REQUIRED' : 'CONNECTION_HEADERS_INVALID' });
		}
		names.add(lower);
	}
	// One problem per field and code is enough to point at it.
	return problems.filter((problem, index) => problems.findIndex((other) => other.field === problem.field && other.code === problem.code) === index);
}

/**
 * What a connection's kind asks of the rest of it. A tracker connection must allow every
 * method its tracker's nodes use: one that does not fails half-way through a step
 * (labels changed, status not). Settings of another kind are refused rather than kept,
 * so a connection never carries a value nothing reads.
 */
function trackerProblems(input: HttpConnectionInput): HttpConnectionProblem[] {
	const kind = input.kind ?? 'http';
	if (!(HTTP_CONNECTION_KINDS as readonly string[]).includes(kind)) return [{ field: 'kind', code: 'CONNECTION_KIND_INVALID' }];
	const problems: HttpConnectionProblem[] = [];
	if (isIssueTrackerKind(kind) && ISSUE_TRACKER_METHODS[kind].some((method) => !input.methods.includes(method))) {
		problems.push({ field: 'methods', code: 'CONNECTION_METHODS_TRACKER' });
	}
	const deployment = input.deployment ?? null;
	const siteUrl = input.siteUrl ?? null;
	if (kind === 'jira') {
		if (deployment === null || !(JIRA_DEPLOYMENTS as readonly string[]).includes(deployment)) problems.push({ field: 'deployment', code: 'CONNECTION_DEPLOYMENT_REQUIRED' });
		if (siteUrl !== null && !webPage(siteUrl)) problems.push({ field: 'siteUrl', code: 'CONNECTION_SITE_URL_INVALID' });
	} else {
		if (deployment !== null) problems.push({ field: 'deployment', code: 'CONNECTION_SETTING_UNUSED' });
		if (siteUrl !== null) problems.push({ field: 'siteUrl', code: 'CONNECTION_SETTING_UNUSED' });
	}
	return problems;
}

/** Whether `value` is an https page origin a link may start with: no credentials, query or fragment. */
function webPage(value: string): boolean {
	if (value.length > HTTP_CONNECTION_LIMITS.baseUrl) return false;
	const target = connectionTarget(value);
	return target !== null && target.origin.startsWith('https:');
}

export type ConnectionUrlResult = { ok: true; url: URL } | { ok: false; code: 'HTTP_PATH_INVALID' | 'HTTP_ORIGIN_MISMATCH'; message: string };

/**
 * The URL a request goes to: the connection's base path followed by `path`, refused
 * unless it is still under the connection's origin and base path.
 *
 * `path` is the rendered template, its filled-in values already encoded. What is checked
 * here is what the author's own text could still do: climb out with `..` (or its encoded
 * form), start a second authority with `//`, or smuggle a backslash or a control
 * character that a server would read differently.
 */
export function connectionRequestUrl(target: ConnectionTarget, path: string): ConnectionUrlResult {
	if (!path.startsWith('/') || path.startsWith('//')) return { ok: false, code: 'HTTP_PATH_INVALID', message: 'The path starts with one /' };
	// eslint-disable-next-line no-control-regex
	if (/[\\\x00-\x20\x7f#]/.test(path)) return { ok: false, code: 'HTTP_PATH_INVALID', message: 'The path has a space, a backslash, a # or a control character' };
	const pathname = path.split('?')[0] ?? '';
	let decoded: string;
	try {
		decoded = decodeURIComponent(pathname);
	} catch {
		return { ok: false, code: 'HTTP_PATH_INVALID', message: 'The path is not valid percent-encoding' };
	}
	if (decoded.split(/[/\\]/).some((segment) => segment === '..' || segment === '.')) {
		return { ok: false, code: 'HTTP_PATH_INVALID', message: 'The path may not contain . or .. segments' };
	}
	let url: URL;
	try {
		url = new URL(`${target.basePath}${path}`, `${target.origin}/`);
	} catch {
		return { ok: false, code: 'HTTP_PATH_INVALID', message: 'The path does not make a URL' };
	}
	if (url.origin !== target.origin || !(url.pathname === target.basePath || url.pathname.startsWith(`${target.basePath}/`))) {
		return { ok: false, code: 'HTTP_ORIGIN_MISMATCH', message: "The request would leave the connection's base URL" };
	}
	return { ok: true, url };
}
