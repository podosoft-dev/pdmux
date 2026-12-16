import { describe, expect, it } from "bun:test";
import type { ResolvedConnection } from "../http-connections/http-connections.service";
import type { EgressRequest, EgressResponse, EgressSender } from "../http-connections/http-egress";
import { issueTrackerClient, TrackerFailure } from "./index";
import { adfFromText, textFromAdf, wikiFromText } from "./jira-document";
import { jiraQuery } from "./jira";

interface Sent {
  method: string;
  path: string;
  body: unknown;
  headers: Record<string, string>;
}

type Reply = { status: number; json?: unknown };

/** A tracker that answers from a table keyed by `METHOD path` (query included), and records what it was sent. */
function fakeTracker(routes: Record<string, Reply | ((sent: Sent) => Reply)>): { send: EgressSender; sent: Sent[] } {
  const sent: Sent[] = [];
  const send: EgressSender = async (request: EgressRequest): Promise<EgressResponse> => {
    const entry: Sent = { method: request.method, path: `${request.url.pathname}${request.url.search}`, body: request.body ? (JSON.parse(request.body) as unknown) : undefined, headers: request.headers };
    sent.push(entry);
    const route = routes[`${entry.method} ${entry.path}`];
    const reply = typeof route === "function" ? route(entry) : (route ?? { status: 599, json: { message: `no route for ${entry.method} ${entry.path}` } });
    const body = Buffer.from(reply.json === undefined ? "" : JSON.stringify(reply.json));
    return { status: reply.status, headers: { "content-type": "application/json" }, body, truncated: false, address: "203.0.113.1" };
  };
  return { send, sent };
}

function tracker(kind: "github" | "jira", baseUrl: string, overrides: Partial<ResolvedConnection> = {}): ResolvedConnection {
  const url = new URL(baseUrl);
  return {
    id: "c1",
    name: kind,
    target: { origin: url.origin, basePath: url.pathname.replace(/\/+$/, "") },
    methods: kind === "github" ? ["GET", "POST", "PATCH", "DELETE"] : ["GET", "POST", "PUT"],
    headers: { authorization: "Bearer s3cret" },
    internal: false,
    kind,
    deployment: kind === "jira" ? "cloud" : null,
    siteUrl: null,
    ...overrides,
  };
}

async function failure(promise: Promise<unknown>): Promise<TrackerFailure> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof TrackerFailure) return error;
    throw error;
  }
  throw new Error("expected a TrackerFailure");
}

const LIST = "/repos/acme/app/issues?state=open&labels=ready,good%20first%20issue&creator=octo&sort=created&direction=asc&per_page=30";

describe("[TC-PDFLOW-034] GitHub: the next issue, labels, status and a comment through the connection", () => {
  it("skips pull requests, takes the oldest issue and says it the same way as every tracker", async () => {
    const pr = { number: 3, title: "A pull request", pull_request: { url: "x" } };
    const issue = { number: 5, title: "Crash on save", body: "Steps", html_url: "https://github.com/acme/app/issues/5", labels: [{ name: "ready" }], state: "open", user: { login: "octo" }, created_at: "2026-12-01T08:00:00Z", updated_at: "2026-12-02T09:30:00Z" };
    const { send, sent } = fakeTracker({ [`GET ${LIST}&page=1`]: { status: 200, json: [pr, issue] } });
    const client = issueTrackerClient(tracker("github", "https://api.github.com"), send, 5_000);
    const found = await client?.find({ project: "acme/app", labels: ["ready", "good first issue"], author: "octo", jql: null, order: "oldest" });
    expect(found).toEqual({ kind: "github", key: "acme/app#5", number: 5, title: "Crash on save", body: "Steps", bodyTruncated: false, url: "https://github.com/acme/app/issues/5", labels: ["ready"], state: "open", author: "octo", createdAt: "2026-12-01T08:00:00.000Z", updatedAt: "2026-12-02T09:30:00.000Z" });
    expect(sent[0]?.headers.authorization).toBe("Bearer s3cret");
    // A page of nothing but pull requests is not the end of the queue.
    const full = Array.from({ length: 30 }, (_, index) => ({ ...pr, number: 100 + index }));
    const paged = fakeTracker({ [`GET ${LIST}&page=1`]: { status: 200, json: full }, [`GET ${LIST}&page=2`]: { status: 200, json: [] } });
    expect(await issueTrackerClient(tracker("github", "https://api.github.com"), paged.send, 5_000)?.find({ project: "acme/app", labels: ["ready", "good first issue"], author: "octo", jql: null, order: "oldest" })).toBeNull();
    expect(paged.sent).toHaveLength(2);
    // GitHub has no JQL, and no repository is not a query.
    expect((await failure(client?.find({ project: null, labels: [], author: null, jql: null, order: "oldest" }) ?? Promise.resolve())).code).toBe("ISSUE_PROJECT_REQUIRED");
    expect((await failure(client?.find({ project: "acme/app", labels: [], author: null, jql: "x = 1", order: "oldest" }) ?? Promise.resolve())).code).toBe("ISSUE_QUERY_UNSUPPORTED");
  });

  it("adds and removes labels, closes as completed and comments last; a label already gone is not a failure", async () => {
    const order: string[] = [];
    const note = (reply: Reply) => (sent: Sent): Reply => {
      order.push(`${sent.method} ${sent.path}`);
      return reply;
    };
    const { send, sent } = fakeTracker({
      "POST /repos/acme/app/issues/5/labels": note({ status: 200, json: [{ name: "done" }] }),
      "DELETE /repos/acme/app/issues/5/labels/working": note({ status: 200, json: [] }),
      "DELETE /repos/acme/app/issues/5/labels/good%20first%20issue": note({ status: 404, json: { message: "Label does not exist" } }),
      "PATCH /repos/acme/app/issues/5": note({ status: 200, json: { html_url: "https://github.com/acme/app/issues/5" } }),
      "POST /repos/acme/app/issues/5/comments": note({ status: 201, json: { id: 77, html_url: "https://github.com/acme/app/issues/5#issuecomment-77" } }),
    });
    const client = issueTrackerClient(tracker("github", "https://api.github.com"), send, 5_000);
    const result = await client?.update("acme/app#5", { addLabels: ["done"], removeLabels: ["working", "good first issue"], status: "closed", comment: "Fixed." });
    expect(order).toEqual([
      "POST /repos/acme/app/issues/5/labels",
      "DELETE /repos/acme/app/issues/5/labels/working",
      "DELETE /repos/acme/app/issues/5/labels/good%20first%20issue",
      "PATCH /repos/acme/app/issues/5",
      "POST /repos/acme/app/issues/5/comments",
    ]);
    expect(sent.find((entry) => entry.method === "PATCH")?.body).toEqual({ state: "closed", state_reason: "completed" });
    expect(result).toEqual({
      key: "acme/app#5",
      url: "https://github.com/acme/app/issues/5",
      added: ["done"],
      removed: ["working"],
      assignee: null,
      status: { from: null, to: "closed", transition: null },
      comment: { id: "77", url: "https://github.com/acme/app/issues/5#issuecomment-77" },
    });
    // A 404 that is not about the label is a missing issue.
    const gone = fakeTracker({ "DELETE /repos/acme/app/issues/9/labels/x": { status: 404, json: { message: "Not Found" } } });
    expect((await failure(issueTrackerClient(tracker("github", "https://api.github.com"), gone.send, 5_000)?.update("acme/app#9", { addLabels: [], removeLabels: ["x"], status: null, comment: null }) ?? Promise.resolve())).code).toBe("ISSUE_NOT_FOUND");
    const bad = fakeTracker({});
    const plain = issueTrackerClient(tracker("github", "https://api.github.com"), bad.send, 5_000);
    expect((await failure(plain?.update("acme/app#5", { addLabels: [], removeLabels: [], status: "Done", comment: null }) ?? Promise.resolve())).code).toBe("ISSUE_STATUS_INVALID");
    expect((await failure(plain?.update("OPS-1", { addLabels: ["x"], removeLabels: [], status: null, comment: null }) ?? Promise.resolve())).code).toBe("ISSUE_KEY_INVALID");
    expect(bad.sent).toHaveLength(0);
  });

  it("reads the tracker's answer as a retry decision: credentials never, a busy tracker by policy", async () => {
    const answers: Array<[number, string, string]> = [
      [401, "ISSUE_TRACKER_DENIED", "never"],
      [403, "ISSUE_TRACKER_DENIED", "never"],
      [422, "ISSUE_TRACKER_REFUSED", "never"],
      [429, "ISSUE_TRACKER_RATE_LIMITED", "policy"],
      [502, "ISSUE_TRACKER_UNAVAILABLE", "policy"],
      [302, "HTTP_REDIRECT_NOT_FOLLOWED", "never"],
    ];
    for (const [status, code, retry] of answers) {
      const { send } = fakeTracker({ "POST /repos/acme/app/issues/5/comments": { status, json: { message: "Validation Failed", errors: { body: "too long" } } } });
      const error = await failure(issueTrackerClient(tracker("github", "https://api.github.com"), send, 5_000)?.update("acme/app#5", { addLabels: [], removeLabels: [], status: null, comment: "x" }) ?? Promise.resolve());
      expect([error.code, error.retry, error.status]).toEqual([code, retry, status]);
    }
    // A method the connection does not allow is refused before anything is sent.
    const { send, sent } = fakeTracker({});
    const narrow = issueTrackerClient(tracker("github", "https://api.github.com", { methods: ["GET"] }), send, 5_000);
    expect((await failure(narrow?.update("acme/app#5", { addLabels: ["x"], removeLabels: [], status: null, comment: null }) ?? Promise.resolve())).code).toBe("HTTP_METHOD_NOT_ALLOWED");
    expect(sent).toHaveLength(0);
    // A plain connection is not a tracker.
    expect(issueTrackerClient(tracker("github", "https://api.github.com", { kind: "http" }), send, 5_000)).toBeNull();
  });
});

describe("[TC-PDFLOW-035] Jira: JQL, Atlassian documents and transitions by name, for Cloud and Data Center", () => {
  it("builds JQL from the node's fields, quoted, open issues only, in the node's order", () => {
    expect(jiraQuery({ project: "OPS", labels: ["pdmux-auto"], author: "712020:abc", jql: "priority = High", order: "oldest" })).toBe(
      'project = "OPS" AND labels = "pdmux-auto" AND reporter = "712020:abc" AND statusCategory != Done AND (priority = High) ORDER BY created ASC, key ASC',
    );
    expect(jiraQuery({ project: null, labels: [], author: null, jql: null, order: "newest" })).toBe("statusCategory != Done ORDER BY created DESC, key DESC");
    expect(() => jiraQuery({ project: "acme/app", labels: [], author: null, jql: null, order: "oldest" })).toThrow(TrackerFailure);
    expect(() => jiraQuery({ project: "OPS", labels: ["two words"], author: null, jql: null, order: "oldest" })).toThrow("no spaces");
  });

  it("Cloud searches /search/jql and flattens the description; Data Center searches /search with the JQL in the query", async () => {
    const description = { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "Line one" }, { type: "hardBreak" }, { type: "text", text: "line two" }] }, { type: "codeBlock", content: [{ type: "text", text: "npm test" }] }] };
    const item = (body: unknown) => ({ key: "OPS-7", fields: { summary: "Fix login", description: body, labels: ["pdmux-auto"], status: { name: "To Do" }, reporter: { displayName: "Ana" }, created: "2026-12-10T19:00:00.000+0900", updated: "2026-12-11T10:00:00.000+0000" } });
    const cloud = fakeTracker({ "POST /rest/api/3/search/jql": { status: 200, json: { issues: [item(description)], isLast: true } } });
    const found = await issueTrackerClient(tracker("jira", "https://acme.atlassian.net"), cloud.send, 5_000)?.find({ project: "OPS", labels: ["pdmux-auto"], author: null, jql: null, order: "oldest" });
    expect(cloud.sent[0]?.body).toEqual({ jql: 'project = "OPS" AND labels = "pdmux-auto" AND statusCategory != Done ORDER BY created ASC, key ASC', maxResults: 1, fields: ["summary", "description", "labels", "status", "reporter", "created", "updated"] });
    expect(found).toEqual({ kind: "jira", key: "OPS-7", number: null, title: "Fix login", body: "Line one\nline two\nnpm test", bodyTruncated: false, url: "https://acme.atlassian.net/browse/OPS-7", labels: ["pdmux-auto"], state: "To Do", author: "Ana", createdAt: "2026-12-10T10:00:00.000Z", updatedAt: "2026-12-11T10:00:00.000Z" });

    const jql = encodeURIComponent('project = "OPS" AND statusCategory != Done ORDER BY created ASC, key ASC');
    const server = fakeTracker({ [`GET /jira/rest/api/2/search?jql=${jql}&maxResults=1&fields=summary,description,labels,status,reporter,created,updated`]: { status: 200, json: { issues: [item("Plain text")] } } });
    const dc = issueTrackerClient(tracker("jira", "https://jira.example/jira", { deployment: "datacenter" }), server.send, 5_000);
    expect(await dc?.find({ project: "OPS", labels: [], author: null, jql: null, order: "oldest" })).toMatchObject({ key: "OPS-7", body: "Plain text", url: "https://jira.example/jira/browse/OPS-7" });
    // Through Atlassian's gateway the link comes from the site the connection names, or is absent.
    const gateway = fakeTracker({ "POST /ex/jira/c-1/rest/api/3/search/jql": { status: 200, json: { issues: [item(null)] } } });
    expect((await issueTrackerClient(tracker("jira", "https://api.atlassian.com/ex/jira/c-1"), gateway.send, 5_000)?.find({ project: null, labels: [], author: null, jql: "project = OPS", order: "oldest" }))?.url).toBeNull();
    const named = fakeTracker({ "POST /ex/jira/c-1/rest/api/3/search/jql": { status: 200, json: { issues: [item(null)] } } });
    expect((await issueTrackerClient(tracker("jira", "https://api.atlassian.com/ex/jira/c-1", { siteUrl: "https://acme.atlassian.net" }), named.send, 5_000)?.find({ project: null, labels: [], author: null, jql: "project = OPS", order: "oldest" }))?.url).toBe("https://acme.atlassian.net/browse/OPS-7");
    const empty = fakeTracker({ "POST /rest/api/3/search/jql": { status: 200, json: { issues: [] } } });
    expect(await issueTrackerClient(tracker("jira", "https://acme.atlassian.net"), empty.send, 5_000)?.find({ project: "OPS", labels: [], author: null, jql: null, order: "oldest" })).toBeNull();
  });

  it("relabels, moves the issue by a transition's name or its target status, then comments as a document", async () => {
    const transitions = { transitions: [{ id: "11", name: "Start", to: { name: "In Progress" } }, { id: "31", name: "Resolve", to: { name: "Done" } }] };
    const { send, sent } = fakeTracker({
      "PUT /rest/api/3/issue/OPS-7": { status: 204 },
      "GET /rest/api/3/issue/OPS-7?fields=status": { status: 200, json: { fields: { status: { name: "In Progress" } } } },
      "GET /rest/api/3/issue/OPS-7/transitions": { status: 200, json: transitions },
      "POST /rest/api/3/issue/OPS-7/transitions": { status: 204 },
      "POST /rest/api/3/issue/OPS-7/comment": { status: 201, json: { id: "10001" } },
    });
    const client = issueTrackerClient(tracker("jira", "https://acme.atlassian.net"), send, 5_000);
    const result = await client?.update("OPS-7", { addLabels: ["pdmux-done"], removeLabels: ["pdmux-working"], status: "done", comment: "Fixed.\n\n```\nok 12\n```" });
    expect(sent.map((entry) => `${entry.method} ${entry.path}`)).toEqual([
      "PUT /rest/api/3/issue/OPS-7",
      "GET /rest/api/3/issue/OPS-7?fields=status",
      "GET /rest/api/3/issue/OPS-7/transitions",
      "POST /rest/api/3/issue/OPS-7/transitions",
      "POST /rest/api/3/issue/OPS-7/comment",
    ]);
    expect(sent[0]?.body).toEqual({ update: { labels: [{ add: "pdmux-done" }, { remove: "pdmux-working" }] } });
    expect(sent[3]?.body).toEqual({ transition: { id: "31" } });
    expect(sent[4]?.body).toEqual({ body: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text: "Fixed." }] }, { type: "codeBlock", content: [{ type: "text", text: "ok 12" }] }] } });
    expect(result).toEqual({
      key: "OPS-7",
      url: "https://acme.atlassian.net/browse/OPS-7",
      added: ["pdmux-done"],
      removed: ["pdmux-working"],
      assignee: null,
      status: { from: "In Progress", to: "Done", transition: "Resolve" },
      comment: { id: "10001", url: "https://acme.atlassian.net/browse/OPS-7?focusedCommentId=10001" },
    });

    // Already there: nothing to move, so a retried step does not fail on its own work.
    const settled = fakeTracker({ "GET /rest/api/3/issue/OPS-7?fields=status": { status: 200, json: { fields: { status: { name: "Done" } } } } });
    expect((await issueTrackerClient(tracker("jira", "https://acme.atlassian.net"), settled.send, 5_000)?.update("OPS-7", { addLabels: [], removeLabels: [], status: "Done", comment: null }))?.status).toEqual({ from: "Done", to: "Done", transition: null });
    expect(settled.sent).toHaveLength(1);

    // No such transition: the step says which ones there are.
    const stuck = fakeTracker({
      "GET /rest/api/3/issue/OPS-7?fields=status": { status: 200, json: { fields: { status: { name: "To Do" } } } },
      "GET /rest/api/3/issue/OPS-7/transitions": { status: 200, json: transitions },
    });
    const error = await failure(issueTrackerClient(tracker("jira", "https://acme.atlassian.net"), stuck.send, 5_000)?.update("OPS-7", { addLabels: [], removeLabels: [], status: "Shipped", comment: null }) ?? Promise.resolve());
    expect(error.code).toBe("ISSUE_TRANSITION_NOT_FOUND");
    expect(error.message).toContain("Start → In Progress, Resolve → Done");

    // Data Center takes wiki text on REST v2.
    const dc = fakeTracker({ "POST /rest/api/2/issue/OPS-7/comment": { status: 201, json: { id: "5" } } });
    await issueTrackerClient(tracker("jira", "https://jira.example", { deployment: "datacenter" }), dc.send, 5_000)?.update("OPS-7", { addLabels: [], removeLabels: [], status: null, comment: "See:\n```\nlog\n```" });
    expect(dc.sent[0]?.body).toEqual({ body: "See:\n\n{noformat}\nlog\n{noformat}" });
    // A blank comment (a template that rendered to nothing) posts nothing.
    const quiet = fakeTracker({});
    expect((await issueTrackerClient(tracker("jira", "https://acme.atlassian.net"), quiet.send, 5_000)?.update("OPS-7", { addLabels: [], removeLabels: [], status: null, comment: "  " }))?.comment).toBeNull();
    expect(quiet.sent).toHaveLength(0);
  });

  it("writes and reads Atlassian documents: paragraphs, line breaks, code blocks, never an empty text node", () => {
    expect(adfFromText("a\nb\n\n\n```sh\necho 1\n```\nafter")).toEqual({
      type: "doc",
      version: 1,
      content: [
        { type: "paragraph", content: [{ type: "text", text: "a" }, { type: "hardBreak" }, { type: "text", text: "b" }] },
        { type: "codeBlock", attrs: { language: "sh" }, content: [{ type: "text", text: "echo 1" }] },
        { type: "paragraph", content: [{ type: "text", text: "after" }] },
      ],
    });
    expect(adfFromText("```\n```").content).toEqual([{ type: "codeBlock", content: [] }]);
    expect(JSON.stringify(adfFromText("x\n\n\n\ny"))).not.toContain('"text":""');
    expect(textFromAdf(adfFromText("one\ntwo\n\n```\nthree\n```"))).toBe("one\ntwo\nthree");
    expect(textFromAdf({ type: "doc", content: [{ type: "paragraph", content: [{ type: "mention", attrs: { text: "@Ana" } }, { type: "text", text: " look" }] }] })).toBe("@Ana look");
    expect(textFromAdf(null)).toBe("");
    expect(wikiFromText("x\n```\ny\n```")).toBe("x\n\n{noformat}\ny\n{noformat}");
  });
});
