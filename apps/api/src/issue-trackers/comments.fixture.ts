/**
 * What the trackers answer about an issue's comments and about whose credentials they are, for specs.
 *
 * GitHub's shapes were read from this product's own public repository on 2026-12-20: a comment carries `author_association`,
 * `body`, `created_at`, `html_url`, `id`, `issue_url`, `node_id`, `performed_via_github_app`, `updated_at`, `url` and `user`, whose
 * `type` is `User` or `Bot` and whose login ends in `[bot]` for an app; the list is oldest first, and a page past the last one is
 * `[]`. ⚠ NOT MEASURED: what `/user` answers an app's installation token (403 as documented for a token without the right), and
 * all of Jira, which is from Atlassian's API description (https://developer.atlassian.com/cloud/jira/platform/rest/v3/, read
 * 2026-12-20): `comments` newest first with `orderBy=-created`, `startAt`, `maxResults`, `total`, and an author with
 * `accountId`, `accountType` and `displayName`, or `name` on Data Center, which has no `accountType`.
 */
export interface FakePerson {
  /** The login, the account id or the user name. */
  id: string;
  name?: string;
  app?: boolean;
}

export interface FakeComment {
  id: number;
  at: number;
  by: FakePerson | null;
  body?: string;
}

type Json = Record<string, unknown>;
type Answer = { status: number; json?: unknown };

const seconds = (at: number): string => new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z");
const jiraTime = (at: number): string => new Date(at).toISOString().replace("Z", "+0000");

export class FakeComments {
  /** By issue key, oldest first. */
  readonly byIssue = new Map<string, FakeComment[]>();
  /** The account the credentials belong to, or the status their question is refused with. */
  me: FakePerson | number = { id: "flow-account" };
  /** The issue of each request for comments, in order. */
  readonly read: string[] = [];
  accountsAsked = 0;
  /** How Jira puts comments of one moment when it is asked for the newest first. It does not say, so a test may turn it round. */
  tiesNewestFirst = true;
  private next = 100;

  say(key: string, by: FakePerson | null, at: number, body = "words"): FakeComment {
    const comment = { id: (this.next += 1), at, by, body };
    this.byIssue.set(key, [...(this.byIssue.get(key) ?? []), comment]);
    return comment;
  }

  /** The number the next comment gets. */
  startAt(id: number): void {
    this.next = id - 1;
  }

  count(key: string): number {
    return this.byIssue.get(key)?.length ?? 0;
  }

  /** GitHub's answer, or null when the request is about something else. */
  github(method: string, path: string, query: URLSearchParams): Answer | null {
    if (method !== "GET") return null;
    if (path === "/user") {
      this.accountsAsked += 1;
      if (typeof this.me === "number") return { status: this.me, json: { message: "Resource not accessible by integration", status: String(this.me) } };
      return { status: 200, json: { login: this.me.id, id: 1, type: this.me.app ? "Bot" : "User" } };
    }
    const project = /^\/repos\/([^/]+\/[^/]+)\/issues\/comments$/.exec(path)?.[1];
    if (project) {
      const size = Math.min(100, Number(query.get("per_page") ?? "30"));
      const start = (Number(query.get("page") ?? "1") - 1) * size;
      const since = Date.parse(query.get("since") ?? "") || 0;
      const all = [...this.byIssue].flatMap(([key, list]) => key.startsWith(project + "#") ? list.filter((c) => c.at > since).map((c) => this.githubComment(key, c)) : []);
      const direction = query.get("direction") === "desc" ? -1 : 1;
      all.sort((a, b) => direction * (Number(a.id) - Number(b.id)));
      return { status: 200, json: all.slice(start, start + size) };
    }
    const [, owner, repo, number] = /^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)\/comments$/.exec(path) ?? [];
    if (number === undefined) return null;
    const key = `${owner}/${repo}#${number}`;
    this.read.push(key);
    // 30 to a page unless asked, 100 at most.
    const size = Math.min(100, Number(query.get("per_page") ?? "30"));
    const page = Number(query.get("page") ?? "1");
    const all = this.byIssue.get(key) ?? [];
    return { status: 200, json: all.slice((page - 1) * size, page * size).map((comment) => this.githubComment(key, comment)) };
  }

  private githubComment(key: string, { id, at, by, body }: FakeComment): Json {
    const page = `https://github.com/${key.replace("#", "/issues/")}`;
    return {
      id, node_id: `IC_${id}`, url: `https://api.github.com/comments/${id}`, html_url: `${page}#issuecomment-${id}`, issue_url: page, body,
      user: by ? { login: by.id, id: 2, type: by.app ? "Bot" : "User" } : null, author_association: "NONE", performed_via_github_app: null,
      created_at: seconds(at), updated_at: seconds(at),
    };
  }

  /** Jira's answer, or null when the request is about something else. */
  jira(method: string, path: string, query: URLSearchParams): Answer | null {
    if (method !== "GET") return null;
    const cloud = path.includes("/rest/api/3/");
    if (path.endsWith("/myself")) {
      this.accountsAsked += 1;
      if (typeof this.me === "number") return { status: this.me, json: { errorMessages: ["You do not have permission"] } };
      return { status: 200, json: this.jiraPerson(this.me, cloud) };
    }
    const key = /\/issue\/([A-Z][A-Z0-9_]*-\d+)\/comment$/.exec(path)?.[1];
    if (key === undefined) return null;
    this.read.push(key);
    const all = [...(this.byIssue.get(key) ?? [])];
    if (query.get("orderBy") === "-created") all.sort((a, b) => b.at - a.at || (this.tiesNewestFirst ? b.id - a.id : a.id - b.id));
    const startAt = Number(query.get("startAt") ?? "0");
    const maxResults = Math.min(100, Number(query.get("maxResults") ?? "50"));
    const comments = all.slice(startAt, startAt + maxResults).map(({ id, at, by, body }) => ({
      self: `https://acme.atlassian.net/rest/api/3/issue/1/comment/${id}`, id: String(id), ...(by ? { author: this.jiraPerson(by, cloud) } : {}),
      body: cloud ? { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: body }] }] } : body,
      created: jiraTime(at), updated: jiraTime(at),
    }));
    return { status: 200, json: { startAt, maxResults, total: all.length, comments } };
  }

  private jiraPerson(person: FakePerson, cloud: boolean): Json {
    const common = { displayName: person.name ?? person.id, active: true };
    return cloud ? { ...common, accountId: person.id, accountType: person.app ? "app" : "atlassian" } : { ...common, name: person.id, key: `JIRAUSER${person.id.length}` };
  }
}
