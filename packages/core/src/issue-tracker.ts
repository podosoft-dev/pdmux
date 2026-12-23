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

import { textLength } from './workflow-task.js';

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

/**
 * The web origin of the GitHub a connection reaches, from the origin of its API base: `https://api.github.com`
 * is `https://github.com`; a GitHub Enterprise Server serves its API (`/api/v3`) and its pages from one origin.
 * The server reads issues' attachments by it and the issue templates match a pull request's address by it.
 */
export function githubWebOrigin(apiOrigin: string): string {
	return apiOrigin === 'https://api.github.com' ? 'https://github.com' : apiOrigin;
}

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
export const ISSUE_LABEL_PATTERN = /^(?=\S)[^,"\\\x00-\x1f\x7f]{1,100}(?<=\S)$/u;
/** `issue.find`'s `project`: a GitHub `owner/repo` or a Jira project key. */
export const ISSUE_PROJECT_PATTERN = /^(?:[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}|[A-Z][A-Z0-9_]{0,254})$/;
/** `issue.find`'s `author`: a GitHub login or a Jira account id. */
export const ISSUE_AUTHOR_PATTERN = /^[A-Za-z0-9:_.-]{1,128}$/;
/**
 * GitHub's `author_association` values that `issue.find`'s `fromMembers` takes. `COLLABORATOR` is somebody from outside the
 * organization who was given access to the repository, so it is not one of them.
 * ⚠ GITHUB ANSWERS FOR WHOEVER ASKS: a member who keeps the membership private is `MEMBER` to credentials that may see the
 * organization's members, and `CONTRIBUTOR` or `NONE` to any other.
 */
export const GITHUB_MEMBER_ASSOCIATIONS = ['OWNER', 'MEMBER'] as const;
/** `issue.update`'s `status`: a name, one line. */
export const ISSUE_STATUS_PATTERN = /^[^\x00-\x1f\x7f]{1,100}$/;
/**
 * A label and a status as `issue.update` writes them: the value itself, or a template that fills it in, which may be longer
 * than what it comes to. The value is held to the pattern above once it is filled in.
 */
export const ISSUE_LABEL_TEMPLATE_PATTERN = /^(?:(?=\S)[^,"\\\x00-\x1f\x7f]{1,100}(?<=\S)|(?=[^\x00-\x1f\x7f]*\{\{)[^\x00-\x1f\x7f]{1,300})$/u;
export const ISSUE_STATUS_TEMPLATE_PATTERN = /^(?:[^\x00-\x1f\x7f]{1,100}|(?=[^\x00-\x1f\x7f]*\{\{)[^\x00-\x1f\x7f]{1,300})$/u;
/** The order `issue.find` takes matches in: the oldest first works a queue in the order it was filled. */
export const ISSUE_FIND_ORDERS = ['oldest', 'newest'] as const;
export type IssueFindOrder = (typeof ISSUE_FIND_ORDERS)[number];
/** The longest comment `issue.update` posts, in characters; GitHub takes 65,536 and Jira 32,767. */
export const ISSUE_COMMENT_MAX = 16_000;
/** The most of an issue's body `issue.find` and `issue.get` pass on, in characters. */
export const ISSUE_BODY_MAX = 8_000;

/**
 * `issue.update`'s `assignee`: a GitHub login, a Jira Cloud account id or a Jira Data Center
 * user name, `@me` for the account the connection's credentials belong to, or `@none` to leave
 * the issue with no assignee (on GitHub, which may have several, every one is taken off).
 */
export const ISSUE_ASSIGNEE_SELF = '@me';
export const ISSUE_ASSIGNEE_NONE = '@none';
export const ISSUE_ASSIGNEE_PATTERN = /^(?:@me|[A-Za-z0-9:_.@\[\]-]{1,128})$/;

/**
 * How much of an issue `issue.get` reads. Every cut is reported in the output
 * (`bodyTruncated`, `commentsOmitted`, `attachmentsOmitted`), never silent.
 */
export const ISSUE_GET_LIMITS = {
	/** `comments`: how many of the latest comments, and the default. */
	comments: { default: 10, max: 50 },
	/** The description, in characters: `issue.find` stops at `ISSUE_BODY_MAX`, this reads what that cuts off. */
	description: 32_000,
	/** Each comment's body, in characters. */
	commentBody: 8_000,
	/** All the comment bodies together. The oldest of the chosen comments are left out first. */
	commentsTotal: 64_000,
	/** Comments asked of a tracker in one call, so no answer nears the 2 MiB a step reads. */
	commentPage: 20,
	/** Attachments listed, and the longest name and reference kept. */
	attachments: 50,
	attachmentName: 200,
	attachmentRef: 1_024,
} as const;

/**
 * What `issue.find` may skip, set by its `skip` block (absent: nothing is skipped, as before).
 * `held`: an issue that is the subject of an open run of this workflow (`workflow`), of any
 * workflow of the organization (`any`), or is not looked at (`off`). `maxAttempts` skips an
 * issue this workflow already ran that many times; `cooldownMinutes` one whose last run ended
 * less than that ago. Every ended run with the issue as its subject counts, whatever its ending,
 * unless `countStatuses` names the endings that count. With `resetOnChange`, an issue that changed
 * after this workflow's last run about it ended is counted from the start again.
 */
export const ISSUE_SKIP_HELD = ['workflow', 'any', 'off'] as const;
export type IssueSkipHeld = (typeof ISSUE_SKIP_HELD)[number];
/** How a run may end, for `skip.countStatuses`: which endings `maxAttempts` counts. Absent, all of them. */
export const ISSUE_SKIP_COUNT_STATUSES = ['succeeded', 'failed', 'cancelled', 'handed-over'] as const;
export type IssueSkipCountStatus = (typeof ISSUE_SKIP_COUNT_STATUSES)[number];
/**
 * `issue.find`'s `recentMinutes`: only what became something to do this recently (made, opened again, given a label the node
 * asks for). Not under 5, for a tracker's search shows a change late; not over a day, for it is a question about "lately".
 */
export const ISSUE_RECENT_MINUTES = { min: 5, max: 1_440 } as const;

/** `issue.find`'s `lastCommentBy`: whose the last comment is. `others` is anybody but the connection's account and apps. */
export const ISSUE_LAST_COMMENT_BY = ['others', 'connection'] as const;
export type IssueLastCommentBy = (typeof ISSUE_LAST_COMMENT_BY)[number];
/** `issue.find`'s `quietMinutes`: only an issue whose last comment is at least this old. */
export const ISSUE_QUIET_MINUTES = { min: 1, max: 1_440 } as const;
export const ISSUE_LAST_COMMENT_LIMITS = {
	/** The newest comments among which the last one that is not an app's is looked for. */
	looked: 10,
	/** The requests for comments one `issue.find` sends before it stops and says that there may be more. */
	reads: 30,
} as const;

/** The one value of `skip.createdBefore`: pass over the issues made before the workflow was last switched on. */
export const ISSUE_CREATED_BEFORE_ENABLED = 'enabled';
export const ISSUE_SKIP_LIMITS = {
	maxAttempts: { min: 1, max: 20 },
	cooldownMinutes: { min: 0, max: 1_440 },
	/**
	 * Candidates one `issue.find` looks at before it gives up, per tracker. Neither is told which issues
	 * to leave out: GitHub has no way to, and a deleted issue's key can make Jira refuse the whole query.
	 * GitHub is read up to three pages of 30. Of a Jira the matches' keys and times are listed first (at
	 * most `listedKeys`), and the first few that are not passed over are read.
	 */
	candidates: { github: 90, jira: 10 },
	listedKeys: 500,
	/** With `resetOnChange`, a shorter cool-down than this lets a tracker's own bots start the same issue over and over: the editor says so. */
	resetCooldownAdvised: 10,
	/** Skipped keys named in the output; the counts cover all of them. */
	reportedKeys: 20,
} as const;
/**
 * What `issue.get` may save to a host (its `save` block). The folder is relative to the
 * account's home; the default is unique to the step, so two runs never share one.
 * Limits are per step: `maxFileMiB` for each file, `maxFiles` for the attachments, `totalMiB` for all of them.
 */
export const ISSUE_SAVE_LIMITS = {
	maxFileMiB: { min: 1, max: 25, default: 10 },
	maxFiles: { min: 1, max: 50, default: 10 },
	totalMiB: 50,
	/** `issue.md`, in bytes: the description and comments are cut on a character and marked when cut. */
	markdownBytes: 1_048_576,
	folder: 200,
} as const;

/**
 * What becomes of a save's files (`save.keep`). `always`, the same as leaving it out: they stay. `untilSucceeded`: the
 * server removes what the run wrote once the run has succeeded; a run that ends any other way keeps them.
 */
export const ISSUE_SAVE_KEEPS = ['always', 'untilSucceeded'] as const;
export type IssueSaveKeep = (typeof ISSUE_SAVE_KEEPS)[number];

/** Why an attachment was not saved. */
export const ISSUE_SAVE_SKIP_REASONS = ['too-large', 'over-count', 'over-total', 'host-not-allowed', 'fetch-failed', 'blocked-address'] as const;
export type IssueSaveSkipReason = (typeof ISSUE_SAVE_SKIP_REASONS)[number];

/** What `issue.get` puts in `saved` when it saved: paths are relative to the host account's home, for later templates. */
export interface IssueSaved {
	folder: string;
	/** The path of `issue.md`. */
	issuePath: string;
	/** `issue.md` was cut at `ISSUE_SAVE_LIMITS.markdownBytes`. */
	issueCut: boolean;
	/** `name` is the attachment's cleaned name, number prefix included. */
	/** `size` is null only in a dry run, for a file whose size the tracker does not declare: nothing was downloaded to learn it. */
	files: Array<{ name: string; path: string; size: number | null; mediaType: string | null }>;
	/** `issue.md` and the files together. */
	bytes: number;
	/** The folder's absolute path on the host, for a later step's `cwd`; absent when the host did not say where its home is. */
	path?: string;
	/** Set when the files go once the run has succeeded (`save.keep`). */
	keep?: 'untilSucceeded';
	/** The run succeeded and its files were removed. `folderKept`: something else is in the folder, so it stays. */
	removed?: boolean;
	folderKept?: boolean;
	/** The run succeeded and its files stay: they could not be removed, however often that was tried, or they are `inUse`. */
	left?: boolean;
	/** Why they were left: another run was continued from this one and may read them, or saved to the same folder since. */
	inUse?: boolean;
	/** A dry run that was asked to keep its files wrote them to a folder of its own, which goes once the run has ended. */
	temporary?: boolean;
}

/** What `issue.get` puts in `skipped`: an attachment it was asked to save and did not, with why. */
export interface IssueSaveSkipped {
	name: string;
	reason: IssueSaveSkipReason;
}

/** What a new `issue.find` node in the editor starts with. */
export const ISSUE_SKIP_DEFAULT = { held: 'workflow', maxAttempts: 3, cooldownMinutes: 30 } as const;

/** Why an issue was skipped. `held`: another run holds it (or took it a moment ago). `subject`: nobody holds it, but it is not this run's own subject, which a run with a hold rule works on alone. `created`: it was made before the workflow was last switched on (`createdBefore`). */
export const ISSUE_SKIP_REASONS = ['held', 'attempts', 'cooldown', 'subject', 'created'] as const;
export type IssueSkipReason = (typeof ISSUE_SKIP_REASONS)[number];

/** What `issue.find` says it passed over. Absent from the output when nothing was. */
export interface IssueSkipped {
	total: number;
	reasons: Record<IssueSkipReason, number>;
	/** At most `ISSUE_SKIP_LIMITS.reportedKeys`, in the order they were met. */
	keys: Array<{ key: string; reason: IssueSkipReason; changedWithinGrace?: true }>;
	/** Keys left out of the query itself, which are not counted above. 0 since every issue passed over is counted; a run from before that has its number. */
	leftOut: number;
	/** Set when `issue.find` stopped at its bound with every issue it looked at passed over: there may be more it did not look at. */
	boundReached?: boolean;
	/**
	 * Beside `boundReached`: how many of the issues it looked at the node's own conditions left out (`withoutLabels`,
	 * `fromMembers`, `lastCommentBy`, `quietMinutes`), which are not counted above. Absent when none was.
	 */
	filtered?: number;
}

/** The issue a run is about: set by the first `issue.find` that finds one or the first `issue.get` that reads one, or at the start. */
export interface RunSubject {
	/** At most `RUN_SUBJECT_KEY_MAX` characters. */
	key: string;
	url: string | null;
}
export const RUN_SUBJECT_KEY_MAX = 200;
export const RUN_SUBJECT_URL_MAX = 2_048;

/** A subject as a run stores it, from an issue's `key` and `url`: a key and a URL that fit their columns, or nothing. */
export function cleanSubject(subject: { key?: unknown; url?: unknown } | null | undefined): RunSubject | null {
	const key = typeof subject?.key === 'string' ? subject.key.trim() : '';
	if (key === '' || textLength(key) > RUN_SUBJECT_KEY_MAX) return null;
	const url = typeof subject?.url === 'string' && subject.url.length > 0 && subject.url.length <= RUN_SUBJECT_URL_MAX ? subject.url : null;
	return { key, url };
}

/** The longest a step waits, in all, for a tracker that says it is rate limited, before it fails and leaves the retry to the node's policy. */
export const ISSUE_RATE_LIMIT_WAIT_MAX_MS = 60_000;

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
	/** The description as plain text (a Jira document is flattened), cut at `ISSUE_BODY_MAX` (`issue.get`: `ISSUE_GET_LIMITS.description`). */
	body: string;
	bodyTruncated: boolean;
	/** The page a person opens; null when the connection cannot say (a Jira reached through Atlassian's API gateway without a site URL). */
	url: string | null;
	labels: string[];
	/** GitHub `open`/`closed`; the Jira status name. */
	state: string;
	/** The GitHub login, or the Jira reporter's display name. */
	author: string | null;
	/** When the issue was made and last changed, ISO 8601 in UTC; null when the tracker did not say it in a way that can be read. */
	createdAt: string | null;
	updatedAt: string | null;
}

/** Who wrote a comment and when, without what it says. */
export interface TrackedCommentHead {
	id: string;
	/** The GitHub login, or the Jira author's display name. */
	author: string | null;
	/** The account: a GitHub login, a Jira Cloud account id or a Jira Data Center user name. Null when the tracker names none. */
	authorId: string | null;
	/** Written by an app or a bot, as the tracker says it (GitHub `Bot`, Jira Cloud `app`); Jira Data Center does not say. */
	byApp: boolean;
	/** Written by the account the connection's credentials belong to; null when that account, or the comment's, is not known. */
	byConnection: boolean | null;
	/** ISO 8601 as the tracker gave it. */
	createdAt: string | null;
}

/**
 * The last comment as an output says it. ⚠ ALWAYS AN OBJECT: every part is null when there is no such comment, so a template that names
 * a part of it reads an empty text and not a value that is missing.
 */
export type TrackedLastComment = TrackedCommentHead | { [Part in keyof TrackedCommentHead]: null };

/** One comment `issue.get` returns, oldest of the chosen ones first. */
export interface TrackedComment extends TrackedCommentHead {
	body: string;
	bodyTruncated: boolean;
}

/**
 * A file attached to an issue. Nothing is downloaded: `ref` is what the server later
 * downloads with, through the same connection.
 * - GitHub: a link to an uploaded file or image inside the description or a comment.
 * - Jira: the issue's own attachment entry; `ref` is its content URL.
 */
export interface TrackedAttachment {
	name: string;
	/** Bytes, when the tracker says; GitHub does not. */
	size: number | null;
	mediaType: string | null;
	ref: string;
	/** Where it was found: the description, a comment (see `commentId`), or the issue's attachment list. */
	source: 'description' | 'comment' | 'issue';
	commentId: string | null;
}

/** What `issue.get` puts in its output. The first fields are `issue.find`'s, so a template reads either the same way. */
export interface TrackedIssueDetail extends TrackedIssue {
	/** The account that opened it, written as a comment's `authorId` is. */
	authorId: string | null;
	assignee: string | null;
	assigneeId: string | null;
	/** The account the connection's credentials belong to; null when the tracker does not say. */
	connectionAccount: string | null;
	/** How many comments the issue has, when the tracker says. */
	commentCount: number | null;
	/** The latest comments, oldest first. */
	comments: TrackedComment[];
	/**
	 * The newest comment that is not an app's (one of the connection's own account counts, an app or not), among the newest
	 * `ISSUE_LAST_COMMENT_LIMITS.looked`; every part is null when there is none. Absent when the node asked for no comments: none was looked at.
	 */
	lastComment?: TrackedLastComment;
	/** Comments among the latest ones asked for that were left out to stay within the total. */
	commentsOmitted: number;
	/** Null when the node did not ask for them. */
	attachments: TrackedAttachment[] | null;
	attachmentsOmitted: number;
}
