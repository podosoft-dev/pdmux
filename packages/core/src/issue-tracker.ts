/**
 * Issue trackers: the connection kinds and the shape the `issue.*` workflow nodes share.
 *
 * A workflow that works through a queue of issues (find the next one, label it, comment on
 * it, close it) used to spell out a tracker's REST API in `http.request` nodes: paths,
 * label endpoints, which items are pull requests. That knowledge then lived in every
 * workflow, a queue took a dozen nodes, and Jira could not be done that way at all: a
 * status change needs the transition id the issue's workflow gives the target status,
 * which only a lookup by name can find, and a Cloud comment is an Atlassian Document, not
 * a string.
 *
 * So a connection says which tracker it reaches (`kind`), the server speaks that
 * tracker's API, and two nodes speak in issues: `issue.find` takes the next one a query
 * matches, and `issue.update` comments, relabels and moves one in a single step. The
 * fields and the output are the same for every tracker; what a field means for one
 * tracker is written beside it.
 */

/** What a named connection reaches. `http` is a plain connection for `http.request`. */
export const HTTP_CONNECTION_KINDS = ['http', 'github', 'jira'] as const;
export type HttpConnectionKind = (typeof HTTP_CONNECTION_KINDS)[number];

/** The kinds the `issue.*` nodes work with. */
export const ISSUE_TRACKER_KINDS = ['github', 'jira'] as const;
export type IssueTrackerKind = (typeof ISSUE_TRACKER_KINDS)[number];

/**
 * Where a Jira lives. Cloud speaks REST v3 (comments are Atlassian Documents, search is
 * `/search/jql`); Data Center speaks v2 (comments are text, search is `/search`).
 */
export const JIRA_DEPLOYMENTS = ['cloud', 'datacenter'] as const;
export type JiraDeployment = (typeof JIRA_DEPLOYMENTS)[number];

/**
 * The methods each tracker kind needs. A tracker connection must allow all of them: a
 * node fails part-way through otherwise (labels added, status not changed).
 */
export const ISSUE_TRACKER_METHODS: Record<IssueTrackerKind, readonly string[]> = {
	github: ['GET', 'POST', 'PATCH', 'DELETE'],
	jira: ['GET', 'POST', 'PUT'],
};

/** Where a new connection of each kind usually points. A person may change it (GitHub Enterprise, a self-hosted Jira). */
export const ISSUE_TRACKER_DEFAULT_BASE_URL: Record<IssueTrackerKind, string> = {
	github: 'https://api.github.com',
	jira: 'https://your-site.atlassian.net',
};

export function isIssueTrackerKind(kind: unknown): kind is IssueTrackerKind {
	return (ISSUE_TRACKER_KINDS as readonly unknown[]).includes(kind);
}

/**
 * A GitHub issue's key: `owner/repo#123`. One string names the issue everywhere a node
 * takes one, so `issue.update` needs no repository field.
 */
export const GITHUB_ISSUE_KEY_PATTERN = /^([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})#([1-9][0-9]{0,9})$/;
/** A Jira issue's key: `ABC-123`. */
export const JIRA_ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]{0,254}-[1-9][0-9]{0,9}$/;
/** A GitHub repository as `owner/name`. */
export const GITHUB_REPO_PATTERN = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/;

export type ParsedIssueKey = { kind: 'github'; owner: string; repo: string; number: number } | { kind: 'jira'; key: string };

/** The issue a key names for a tracker kind, or null when the key is not one of that tracker's. */
export function parseIssueKey(kind: IssueTrackerKind, key: string): ParsedIssueKey | null {
	if (kind === 'github') {
		const match = GITHUB_ISSUE_KEY_PATTERN.exec(key);
		if (!match) return null;
		const [, owner = '', repo = '', number = '0'] = match;
		if (repo === '.' || repo === '..') return null;
		return { kind, owner, repo, number: Number(number) };
	}
	return JIRA_ISSUE_KEY_PATTERN.test(key) ? { kind, key } : null;
}

/**
 * What `issue.update`'s `status` means:
 * - GitHub: `closed` (completed), `closed:not_planned`, or `open`.
 * - Jira: the name of a transition, or of the status it leads to, as the issue's workflow
 *   calls it (case does not matter). An issue already in that status is left alone.
 */
export const GITHUB_ISSUE_STATUSES = ['open', 'closed', 'closed:not_planned'] as const;

/** Labels a node adds or removes in one step, and how long one may be. */
export const ISSUE_LABEL_LIMITS = { labels: 10, label: 100 } as const;
/**
 * A label as a node names it. GitHub's may hold spaces and Jira's may not (the server
 * says so for a Jira connection); neither may hold a comma, which separates GitHub's
 * label filter, or a quote or backslash, which would have to be escaped in JQL.
 */
export const ISSUE_LABEL_PATTERN = /^(?=\S)[^,"\\\x00-\x1f\x7f]{1,100}(?<=\S)$/;
/** `issue.find`'s `project`: a GitHub `owner/repo` or a Jira project key. */
export const ISSUE_PROJECT_PATTERN = /^(?:[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}|[A-Z][A-Z0-9_]{0,254})$/;
/** `issue.find`'s `author`: a GitHub login or a Jira account id. */
export const ISSUE_AUTHOR_PATTERN = /^[A-Za-z0-9:_.-]{1,128}$/;
/** `issue.update`'s `status`: a name, one line. */
export const ISSUE_STATUS_PATTERN = /^[^\x00-\x1f\x7f]{1,100}$/;
/** The order `issue.find` takes matches in: the oldest first works a queue in the order it was filled. */
export const ISSUE_FIND_ORDERS = ['oldest', 'newest'] as const;
export type IssueFindOrder = (typeof ISSUE_FIND_ORDERS)[number];
/** The longest comment `issue.update` posts, in characters; GitHub takes 65,536 and Jira 32,767. */
export const ISSUE_COMMENT_MAX = 16_000;
/** The most of an issue's body `issue.find` passes on, in characters. */
export const ISSUE_BODY_MAX = 8_000;

/**
 * What `issue.find` puts in its output when it finds one, the same for every tracker.
 * Templates read it as `nodes.<id>.output.key` and so on.
 */
export interface TrackedIssue {
	kind: IssueTrackerKind;
	/** `owner/repo#123` or `ABC-123`: what `issue.update` and `issue.comment` take. */
	key: string;
	/** GitHub's issue number; null for Jira. */
	number: number | null;
	title: string;
	/** The description as plain text (a Jira document is flattened), cut at `ISSUE_BODY_MAX`. */
	body: string;
	bodyTruncated: boolean;
	/** The page a person opens; null when the connection cannot say (a Jira reached through Atlassian's API gateway without a site URL). */
	url: string | null;
	labels: string[];
	/** GitHub `open`/`closed`; the Jira status name. */
	state: string;
	/** The GitHub login, or the Jira reporter's display name. */
	author: string | null;
}
