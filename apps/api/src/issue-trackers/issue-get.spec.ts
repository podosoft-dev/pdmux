import { describe, expect, it } from "bun:test";
import { ISSUE_GET_LIMITS, ISSUE_RATE_LIMIT_WAIT_MAX_MS } from "@pdmux/core";
import type { ResolvedConnection } from "../http-connections/http-connections.service";
import type { EgressRequest, EgressResponse, EgressSender } from "../http-connections/http-egress";
import { capAttachments, capComments } from "./issue-detail";
import { attachmentsIn } from "./github";
import { issueTrackerClient, TrackerFailure, type TrackerClock } from "./index";
import { rateLimitWait } from "./tracker";
import { wellFormed } from "../common/text-cut";

interface Sent {
  method: string;
  path: string;
  body: unknown;
}
type Reply = { status: number; json?: unknown; headers?: Record<string, string> };

/** A tracker that answers from a table keyed by `METHOD path`; a function sees the call and how many came before it. */
function fakeTracker(routes: Record<string, Reply | ((sent: Sent, n: number) => Reply)>): { send: EgressSender; sent: Sent[] } {
  const sent: Sent[] = [];
  const counts = new Map<string, number>();
  const send: EgressSender = async (request: EgressRequest): Promise<EgressResponse> => {
    const entry: Sent = { method: request.method, path: `${request.url.pathname}${request.url.search}`, body: request.body ? (JSON.parse(request.body) as unknown) : undefined };
    sent.push(entry);
    const id = `${entry.method} ${entry.path}`;
    const n = counts.get(id) ?? 0;
    counts.set(id, n + 1);
    const route = routes[id];
    const reply = typeof route === "function" ? route(entry, n) : (route ?? { status: 599, json: { message: `no route for ${id}` } });
    return {
      status: reply.status,
      headers: { "content-type": "application/json", ...(reply.headers ?? {}) },
      body: Buffer.from(reply.json === undefined ? "" : JSON.stringify(reply.json)),
      truncated: false,
      address: "203.0.113.1",
    };
  };
  return { send, sent };
}

/** The calls about the issue itself: whose the connection is is asked beside them (`issue-comment-author.spec.ts`). */
const ofIssue = (sent: Sent[]): Sent[] => sent.filter((entry) => !/\/(user|myself)$/.test(entry.path));

/** A clock that records what it was asked to wait and does not wait. */
function fakeClock(now = 1_800_000_000_000): TrackerClock & { slept: number[] } {
  const slept: number[] = [];
  return { slept, now: () => now, sleep: async (ms) => void slept.push(ms) };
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

const github = (send: EgressSender, clock?: TrackerClock) => {
  const client = issueTrackerClient(tracker("github", "https://api.github.com"), send, 5_000, clock);
  if (!client) throw new Error("no client");
  return client;
};
const jira = (send: EgressSender, deployment: "cloud" | "datacenter" = "cloud", base = "https://acme.atlassian.net", clock?: TrackerClock) => {
  const client = issueTrackerClient(tracker("jira", base, { deployment }), send, 5_000, clock);
  if (!client) throw new Error("no client");
  return client;
};

// Shapes read from GitHub's REST API for a public issue with comments (2026-12-14): an issue
// carries `comments` (the count), `assignee`, `assignees`, `user.login`; a comment carries
// `id`, `created_at`, `html_url` and `user.login`. Names and text are made up.
const issue47 = {
  html_url: "https://github.com/acme/app/issues/47",
  number: 47,
  title: "Docs say notify has no channel",
  body: "Text of the issue.\n\nSee [trace.log](https://github.com/user-attachments/files/101/trace.log).",
  labels: [{ color: "0075ca", name: "documentation" }, { color: "0e8a16", name: "done" }],
  state: "closed",
  state_reason: "completed",
  user: { login: "octo", type: "User" },
  assignee: null,
  assignees: [],
  comments: 3,
  created_at: "2026-12-11T16:06:11Z",
};
const comment = (id: number, at: string, body: string, login = "octo") => ({ id, html_url: `https://github.com/acme/app/issues/47#issuecomment-${id}`, created_at: at, updated_at: at, author_association: "MEMBER", user: { login, type: "User" }, body });
const three = [comment(1, "2026-12-11T18:03:22Z", "first"), comment(2, "2026-12-11T18:38:40Z", "second", "hana"), comment(3, "2026-12-11T19:05:46Z", "third ![shot](https://github.com/user-attachments/assets/4a8c-ee01)")];

describe("[TC-PDFLOW-108] GitHub issue.get: the issue in full, the latest comments oldest first", () => {
  it("returns the same fields as find plus assignee, comments and the comment count", async () => {
    const { send, sent } = fakeTracker({
      "GET /repos/acme/app/issues/47": { status: 200, json: { ...issue47, assignees: [{ login: "hana" }], assignee: { login: "hana" } } },
      "GET /repos/acme/app/issues/47/comments?per_page=10&page=1": { status: 200, json: three },
    });
    const detail = await github(send).get("acme/app#47", { comments: 10, attachments: false });
    expect(detail).toMatchObject({
      kind: "github", key: "acme/app#47", number: 47, title: "Docs say notify has no channel", url: "https://github.com/acme/app/issues/47",
      state: "closed", labels: ["documentation", "done"], author: "octo", assignee: "hana", commentCount: 3, commentsOmitted: 0, attachments: null,
    });
    expect(detail.body).toContain("Text of the issue.");
    expect(detail.comments.map((entry) => [entry.id, entry.author, entry.createdAt, entry.body.slice(0, 6)])).toEqual([
      ["1", "octo", "2026-12-11T18:03:22Z", "first"],
      ["2", "hana", "2026-12-11T18:38:40Z", "second"],
      ["3", "octo", "2026-12-11T19:05:46Z", "third "],
    ]);
    expect(ofIssue(sent).map((entry) => entry.method)).toEqual(["GET", "GET"]);
  });

  it("reads no comments when none are asked for or none exist, and says an unreadable answer is not an issue", async () => {
    const none = fakeTracker({ "GET /repos/acme/app/issues/47": { status: 200, json: issue47 } });
    expect((await github(none.send).get("acme/app#47", { comments: 0, attachments: false })).comments).toEqual([]);
    expect(ofIssue(none.sent)).toHaveLength(1);
    const bare = fakeTracker({ "GET /repos/acme/app/issues/47": { status: 200, json: { ...issue47, comments: 0 } } });
    expect((await github(bare.send).get("acme/app#47", { comments: 10, attachments: false })).comments).toEqual([]);
    expect(ofIssue(bare.sent)).toHaveLength(1);
    const odd = fakeTracker({ "GET /repos/acme/app/issues/47": { status: 200, json: [] } });
    expect((await failure(github(odd.send).get("acme/app#47", { comments: 1, attachments: false }))).code).toBe("ISSUE_TRACKER_ANSWER_INVALID");
    expect((await failure(github(odd.send).get("OPS-1", { comments: 1, attachments: false }))).code).toBe("ISSUE_KEY_INVALID");
    const gone = fakeTracker({ "GET /repos/acme/app/issues/9": { status: 404, json: { message: "Not Found" } } });
    expect((await failure(github(gone.send).get("acme/app#9", { comments: 1, attachments: false }))).code).toBe("ISSUE_NOT_FOUND");
  });
});

describe("[TC-PDFLOW-109] issue.get: the latest N of a paged comment list, however many pages", () => {
  const many = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => comment(from + index, `2026-12-11T10:${String(from + index).padStart(2, "0")}:00Z`, `c${from + index}`));

  it("takes the last page when it is full, and the end of the page before when it is not", async () => {
    // 7 comments, 3 wanted: pages of 3 are 1-3, 4-6, 7. The last page holds one, so two come from the page before.
    const { send, sent } = fakeTracker({
      "GET /repos/acme/app/issues/47": { status: 200, json: { ...issue47, comments: 7 } },
      "GET /repos/acme/app/issues/47/comments?per_page=3&page=3": { status: 200, json: many(7, 7) },
      "GET /repos/acme/app/issues/47/comments?per_page=3&page=2": { status: 200, json: many(4, 6) },
    });
    const detail = await github(send).get("acme/app#47", { comments: 3, attachments: false });
    expect(detail.comments.map((entry) => entry.body)).toEqual(["c5", "c6", "c7"]);
    expect(ofIssue(sent)).toHaveLength(3);
    const exact = fakeTracker({
      "GET /repos/acme/app/issues/47": { status: 200, json: { ...issue47, comments: 6 } },
      "GET /repos/acme/app/issues/47/comments?per_page=3&page=2": { status: 200, json: many(4, 6) },
    });
    expect((await github(exact.send).get("acme/app#47", { comments: 3, attachments: false })).comments.map((entry) => entry.body)).toEqual(["c4", "c5", "c6"]);
    expect(ofIssue(exact.sent)).toHaveLength(2);
  });

  it("asks for at most 20 comments in a call, so one answer stays under what a step reads", async () => {
    // 45 comments, 30 wanted: pages of 20 are 1-20, 21-40, 41-45. Pages 3 and 2 give 25; page 1 gives the rest.
    const { send, sent } = fakeTracker({
      "GET /repos/acme/app/issues/47": { status: 200, json: { ...issue47, comments: 45 } },
      "GET /repos/acme/app/issues/47/comments?per_page=20&page=3": { status: 200, json: many(41, 45) },
      "GET /repos/acme/app/issues/47/comments?per_page=20&page=2": { status: 200, json: many(21, 40) },
      "GET /repos/acme/app/issues/47/comments?per_page=20&page=1": { status: 200, json: many(1, 20) },
    });
    const detail = await github(send).get("acme/app#47", { comments: 30, attachments: false });
    expect(detail.comments.map((entry) => entry.body)).toEqual(Array.from({ length: 30 }, (_, index) => `c${index + 16}`));
    expect(ofIssue(sent).slice(1).map((entry) => entry.path.split("?")[1])).toEqual(["per_page=20&page=3", "per_page=20&page=2", "per_page=20&page=1"]);
  });

  it("an empty last page (a comment was deleted since the count) is skipped, not the end of the read", async () => {
    // The issue said 7 comments and 3 are wanted: page 3 is asked and is empty now, page 2 still has the latest three.
    const { send, sent } = fakeTracker({
      "GET /repos/acme/app/issues/47": { status: 200, json: { ...issue47, comments: 7 } },
      "GET /repos/acme/app/issues/47/comments?per_page=3&page=3": { status: 200, json: [] },
      "GET /repos/acme/app/issues/47/comments?per_page=3&page=2": { status: 200, json: many(4, 6) },
    });
    const detail = await github(send).get("acme/app#47", { comments: 3, attachments: false });
    expect(detail.comments.map((entry) => entry.body)).toEqual(["c4", "c5", "c6"]);
    expect(ofIssue(sent)).toHaveLength(3);
  });

  it("returns fewer than asked when the issue has fewer", async () => {
    const { send } = fakeTracker({
      "GET /repos/acme/app/issues/47": { status: 200, json: { ...issue47, comments: 2 } },
      "GET /repos/acme/app/issues/47/comments?per_page=10&page=1": { status: 200, json: many(1, 2) },
    });
    expect((await github(send).get("acme/app#47", { comments: 10, attachments: false })).comments.map((entry) => entry.body)).toEqual(["c1", "c2"]);
  });
});

describe("[TC-PDFLOW-110] issue.get: every cut is made and reported", () => {
  it("cuts the description and each comment, and keeps the newest comments within the total", () => {
    const big = "x".repeat(ISSUE_GET_LIMITS.commentBody + 1);
    const raw = Array.from({ length: 20 }, (_, index) => ({ id: String(index), author: "a", authorId: "a", byApp: false, createdAt: `2026-12-11T10:${String(index).padStart(2, "0")}:00Z`, body: big }));
    const { comments, omitted } = capComments(raw, 20, null);
    // 8 comments of 8,000 characters fit in 64,000; the 12 oldest of the 20 are left out.
    expect(comments).toHaveLength(8);
    expect(omitted).toBe(12);
    expect(comments.map((entry) => entry.id)).toEqual(Array.from({ length: 8 }, (_, index) => String(index + 12)));
    expect(comments.every((entry) => entry.body.length === ISSUE_GET_LIMITS.commentBody && entry.bodyTruncated)).toBe(true);
    expect(comments.reduce((sum, entry) => sum + entry.body.length, 0)).toBeLessThanOrEqual(ISSUE_GET_LIMITS.commentsTotal);
    // Asking for fewer than there are takes the newest; comments in one second keep the tracker's order.
    const same = ["a", "b", "c"].map((id) => ({ id, author: null, authorId: null, byApp: false, createdAt: "2026-12-11T10:00:00Z", body: id }));
    expect(capComments(same, 2, null).comments.map((entry) => entry.id)).toEqual(["b", "c"]);
  });

  it("cuts a long description and says so; a short one is whole", async () => {
    const long = fakeTracker({ "GET /repos/acme/app/issues/47": { status: 200, json: { ...issue47, comments: 0, body: "d".repeat(33_000) } } });
    const detail = await github(long.send).get("acme/app#47", { comments: 0, attachments: false });
    expect(detail.body).toHaveLength(32_000);
    expect(detail.bodyTruncated).toBe(true);
    const short = fakeTracker({ "GET /repos/acme/app/issues/47": { status: 200, json: { ...issue47, comments: 0, body: "short" } } });
    expect(await github(short.send).get("acme/app#47", { comments: 0, attachments: false })).toMatchObject({ body: "short", bodyTruncated: false });
  });

  it("lists at most 50 attachments, drops duplicates and a reference too long to download with, and counts what it left out", () => {
    const item = (index: number) => ({ name: `f${index}`, size: null, mediaType: null, ref: `https://github.com/user-attachments/files/${index}/f`, source: "description" as const, commentId: null });
    const sixty = [...Array.from({ length: 60 }, (_, index) => item(index)), item(0), { ...item(99), ref: `https://github.com/user-attachments/files/${"9".repeat(ISSUE_GET_LIMITS.attachmentRef)}` }];
    const { attachments, omitted } = capAttachments(sixty);
    expect(attachments).toHaveLength(50);
    expect(omitted).toBe(11);
    expect(capAttachments([{ ...item(1), name: "n".repeat(500) }]).attachments[0]?.name).toHaveLength(ISSUE_GET_LIMITS.attachmentName);
  });
});

describe("[TC-PDFLOW-111] GitHub issue.get: attachments are the uploaded-file links in the description and the comments", () => {
  it("finds files and images in markdown and html, with the link text as the name, once each", () => {
    const text = [
      "Log: [trace.log](https://github.com/user-attachments/files/101/trace.log).",
      "![shot](https://github.com/user-attachments/assets/4a8c-ee01)",
      '<img width="10" alt="inline" src="https://github.com/user-attachments/assets/9f00-aa11" />',
      "Old style: https://github.com/acme/app/files/555/report%20v2.pdf",
      "Image host: https://private-user-images.githubusercontent.com/1/abc.png?jwt=x",
      "Not an upload: https://github.com/acme/app/issues/3 and https://example.com/user-attachments/files/1/x.txt",
      "Again: [trace.log](https://github.com/user-attachments/files/101/trace.log)",
    ].join("\n");
    expect(attachmentsIn(text, "https://github.com", "description", null).map((entry) => [entry.name, entry.ref, entry.source])).toEqual([
      ["trace.log", "https://github.com/user-attachments/files/101/trace.log", "description"],
      ["shot", "https://github.com/user-attachments/assets/4a8c-ee01", "description"],
      ["9f00-aa11", "https://github.com/user-attachments/assets/9f00-aa11", "description"],
      ["report v2.pdf", "https://github.com/acme/app/files/555/report%20v2.pdf", "description"],
      ["abc.png", "https://private-user-images.githubusercontent.com/1/abc.png?jwt=x", "description"],
      ["trace.log", "https://github.com/user-attachments/files/101/trace.log", "description"],
    ]);
    // A GitHub Enterprise Server's own origin counts; github.com's does not on it.
    expect(attachmentsIn("[a](https://ghe.example/user-attachments/files/1/a.txt) [b](https://github.com/user-attachments/files/2/b.txt)", "https://ghe.example", "comment", "7").map((entry) => [entry.name, entry.commentId])).toEqual([["a", "7"]]);
  });

  it("collects them from the description and from the comments that are returned, only when asked", async () => {
    const routes = {
      "GET /repos/acme/app/issues/47": { status: 200, json: issue47 },
      "GET /repos/acme/app/issues/47/comments?per_page=10&page=1": { status: 200, json: three },
    };
    const asked = await github(fakeTracker(routes).send).get("acme/app#47", { comments: 10, attachments: true });
    expect(asked.attachments?.map((entry) => [entry.name, entry.source, entry.commentId])).toEqual([["trace.log", "description", null], ["shot", "comment", "3"]]);
    expect(asked.attachments?.[0]).toMatchObject({ size: null, mediaType: null, ref: "https://github.com/user-attachments/files/101/trace.log" });
    expect((await github(fakeTracker(routes).send).get("acme/app#47", { comments: 10, attachments: false })).attachments).toBeNull();
    // A comment that was not returned does not contribute its files.
    const last = fakeTracker({ "GET /repos/acme/app/issues/47": { status: 200, json: issue47 }, "GET /repos/acme/app/issues/47/comments?per_page=1&page=3": { status: 200, json: three.slice(2) } });
    expect((await github(last.send).get("acme/app#47", { comments: 1, attachments: true })).attachments?.map((entry) => entry.name)).toEqual(["trace.log", "shot"]);
  });
});

// Jira REST v3 (Cloud) and v2 (Data Center), from the vendor's reference for "Get issue" and
// "Get comments" (fields: id, author.displayName, body, created; the issue's attachment
// entries carry id, filename, size, mimeType, content). NOT MEASURED against a live server.
const adf = (text: string) => ({ type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
const jiraIssue = (description: unknown, attachment: unknown[] = []) => ({
  key: "OPS-7",
  fields: { summary: "Fix login", description, labels: ["auto"], status: { name: "To Do" }, reporter: { displayName: "Ana" }, assignee: { displayName: "Bo", accountId: "5b10" }, attachment },
});
const files = [
  { id: "10001", filename: "trace.log", size: 2048, mimeType: "text/plain", content: "https://acme.atlassian.net/rest/api/3/attachment/content/10001" },
  { id: "10002", filename: "shot.png", size: 9000, mimeType: "image/png", content: "https://acme.atlassian.net/rest/api/3/attachment/content/10002" },
];
const jiraComments = (wrap: (text: string) => unknown) => ({
  startAt: 0, maxResults: 2, total: 5,
  comments: [
    { id: "30", author: { displayName: "Cy" }, body: wrap("newer"), created: "2026-12-10T10:00:00.000+0000" },
    { id: "20", author: { displayName: "Bo" }, body: wrap("older"), created: "2026-12-09T10:00:00.000+0000" },
  ],
});

describe("[TC-PDFLOW-112] Jira issue.get: description, latest comments and the issue's attachment entries", () => {
  it("Cloud flattens documents, puts the newest-first list oldest first, and lists attachments with size and type", async () => {
    const { send, sent } = fakeTracker({
      "GET /rest/api/3/issue/OPS-7?fields=summary,description,labels,status,reporter,created,updated,assignee,attachment": { status: 200, json: jiraIssue(adf("Cannot log in"), files) },
      "GET /rest/api/3/issue/OPS-7/comment?orderBy=-created&maxResults=2": { status: 200, json: jiraComments(adf) },
    });
    const detail = await jira(send).get("OPS-7", { comments: 2, attachments: true });
    expect(detail).toMatchObject({ kind: "jira", key: "OPS-7", title: "Fix login", body: "Cannot log in", state: "To Do", author: "Ana", assignee: "Bo", commentCount: 5, url: "https://acme.atlassian.net/browse/OPS-7" });
    expect(detail.comments.map((entry) => [entry.id, entry.author, entry.body])).toEqual([["20", "Bo", "older"], ["30", "Cy", "newer"]]);
    expect(detail.attachments).toEqual([
      { name: "trace.log", size: 2048, mediaType: "text/plain", ref: files[0]?.content, source: "issue", commentId: null },
      { name: "shot.png", size: 9000, mediaType: "image/png", ref: files[1]?.content, source: "issue", commentId: null },
    ]);
    expect(ofIssue(sent)).toHaveLength(2);
  });

  it("does not ask for attachments or comments that were not wanted, and Data Center reads text on v2", async () => {
    const { send, sent } = fakeTracker({ "GET /rest/api/3/issue/OPS-7?fields=summary,description,labels,status,reporter,created,updated,assignee": { status: 200, json: jiraIssue(adf("x"), files) } });
    const detail = await jira(send).get("OPS-7", { comments: 0, attachments: false });
    expect([detail.attachments, detail.comments, detail.commentCount]).toEqual([null, [], null]);
    expect(ofIssue(sent)).toHaveLength(1);
    const dc = fakeTracker({
      "GET /jira/rest/api/2/issue/OPS-7?fields=summary,description,labels,status,reporter,created,updated,assignee,attachment": { status: 200, json: jiraIssue("Plain *text*", []) },
      "GET /jira/rest/api/2/issue/OPS-7/comment?orderBy=-created&maxResults=2": { status: 200, json: jiraComments((text) => `wiki ${text}`) },
    });
    const server = await jira(dc.send, "datacenter", "https://jira.example/jira").get("OPS-7", { comments: 2, attachments: true });
    expect(server).toMatchObject({ body: "Plain *text*", attachments: [] });
    expect(server.comments.map((entry) => entry.body)).toEqual(["wiki older", "wiki newer"]);
    expect((await failure(jira(dc.send).get("acme/app#1", { comments: 1, attachments: false }))).code).toBe("ISSUE_KEY_INVALID");
  });

  it("[TC-PDFLOW-462] names a refused Jira key cut by character, not through the middle of one", async () => {
    // 119 letters then an emoji: the 120th character is the emoji, which a cut by UTF-16 unit would split.
    const key = `${"a".repeat(119)}\u{1F600}tail`;
    const client = jira(fakeTracker({}).send);
    const read = await failure(client.get(key, { comments: 0, attachments: false }));
    const change = await failure(client.update(key, { addLabels: [], removeLabels: [], status: null, comment: null }));
    for (const refused of [read, change]) {
      expect(refused.code).toBe("ISSUE_KEY_INVALID");
      expect(refused.message).toBe(`${"a".repeat(119)}\u{1F600} is not a Jira issue key (ABC-123)`);
      expect(wellFormed(refused.message)).toBe(refused.message);
    }
  });

  it("reads comments newest first in calls of at most 20 and puts them oldest first", async () => {
    const page = (from: number, to: number) => ({
      total: 30,
      comments: Array.from({ length: to - from + 1 }, (_, index) => ({ id: String(100 - from - index), author: { displayName: "Bo" }, body: adf(`n${from + index}`), created: `2026-12-10T10:${String(59 - from - index).padStart(2, "0")}:00.000+0000` })),
    });
    const { send, sent } = fakeTracker({
      "GET /rest/api/3/issue/OPS-7?fields=summary,description,labels,status,reporter,created,updated,assignee": { status: 200, json: jiraIssue(adf("x")) },
      "GET /rest/api/3/issue/OPS-7/comment?orderBy=-created&maxResults=20": { status: 200, json: page(0, 19) },
      "GET /rest/api/3/issue/OPS-7/comment?orderBy=-created&maxResults=20&startAt=20": { status: 200, json: page(20, 29) },
    });
    const detail = await jira(send).get("OPS-7", { comments: 25, attachments: false });
    expect(detail.comments.map((entry) => entry.body)).toEqual(Array.from({ length: 25 }, (_, index) => `n${24 - index}`));
    expect(ofIssue(sent)).toHaveLength(3);
  });

  it("applies the same caps as GitHub", async () => {
    const attachments = Array.from({ length: 55 }, (_, index) => ({ id: String(index), filename: `f${index}`, size: 1, mimeType: "text/plain", content: `https://acme.atlassian.net/rest/api/3/attachment/content/${index}` }));
    const { send } = fakeTracker({
      "GET /rest/api/3/issue/OPS-7?fields=summary,description,labels,status,reporter,created,updated,assignee,attachment": { status: 200, json: jiraIssue(adf("d".repeat(33_000)), attachments) },
    });
    const detail = await jira(send).get("OPS-7", { comments: 0, attachments: true });
    expect([detail.body.length, detail.bodyTruncated, detail.attachments?.length, detail.attachmentsOmitted]).toEqual([32_000, true, 50, 5]);
  });
});

describe("[TC-PDFLOW-113] issue.update assignee on GitHub: by login, by @me, and a refusal is a failure", () => {
  const route = (assigned: unknown[]) => ({ "PATCH /repos/acme/app/issues/5": (sent: Sent): Reply => ({ status: 200, json: { html_url: "https://github.com/acme/app/issues/5", assignees: sent.body ? assigned : [] } }) });
  const change = (assignee: string) => ({ addLabels: ["working"], removeLabels: [], assignee, status: "closed", comment: "Done." });

  it("replaces the assignee between the labels and the status, then comments last", async () => {
    const { send, sent } = fakeTracker({
      "POST /repos/acme/app/issues/5/labels": { status: 200, json: [] },
      ...route([{ login: "Hana" }]),
      "POST /repos/acme/app/issues/5/comments": { status: 201, json: { id: 1, html_url: "https://github.com/acme/app/issues/5#issuecomment-1" } },
    });
    const result = await github(send).update("acme/app#5", change("hana"));
    expect(sent.map((entry) => `${entry.method} ${entry.path}`)).toEqual([
      "POST /repos/acme/app/issues/5/labels",
      "PATCH /repos/acme/app/issues/5",
      "PATCH /repos/acme/app/issues/5",
      "POST /repos/acme/app/issues/5/comments",
    ]);
    expect(sent[1]?.body).toEqual({ assignees: ["hana"] });
    expect(sent[2]?.body).toEqual({ state: "closed", state_reason: "completed" });
    expect(result.assignee).toBe("hana");
  });

  it("@me is the login of the connection's own account", async () => {
    const { send, sent } = fakeTracker({ "GET /user": { status: 200, json: { login: "robot", type: "User" } }, ...route([{ login: "robot" }]) });
    const result = await github(send).update("acme/app#5", { addLabels: [], removeLabels: [], assignee: "@me", status: null, comment: null });
    expect(sent.map((entry) => `${entry.method} ${entry.path}`)).toEqual(["GET /user", "PATCH /repos/acme/app/issues/5"]);
    expect(sent[1]?.body).toEqual({ assignees: ["robot"] });
    expect(result.assignee).toBe("robot");
  });

  it("fails with ISSUE_ASSIGNEE_REFUSED when GitHub drops the login or says 422, and changes nothing after it", async () => {
    // GitHub answers 200 and leaves out a login that cannot be assigned.
    const dropped = fakeTracker(route([]));
    const error = await failure(github(dropped.send).update("acme/app#5", { addLabels: [], removeLabels: [], assignee: "stranger", status: "closed", comment: "x" }));
    expect([error.code, error.retry]).toEqual(["ISSUE_ASSIGNEE_REFUSED", "never"]);
    expect(dropped.sent.map((entry) => entry.method)).toEqual(["PATCH"]);
    const refused = fakeTracker({ "PATCH /repos/acme/app/issues/5": { status: 422, json: { message: "Validation Failed", errors: [{ resource: "Issue", field: "assignees", code: "invalid" }] } } });
    const second = await failure(github(refused.send).update("acme/app#5", { addLabels: [], removeLabels: [], assignee: "stranger", status: "closed", comment: "x" }));
    expect([second.code, second.status, second.message]).toEqual(["ISSUE_ASSIGNEE_REFUSED", 422, "GitHub refused stranger as the assignee: Validation Failed"]);
    expect(refused.sent).toHaveLength(1);
    expect((await failure(github(refused.send).update("acme/app#5", { addLabels: [], removeLabels: [], assignee: "bad name", status: null, comment: null }))).code).toBe("ISSUE_ASSIGNEE_INVALID");
  });
});

describe("[TC-PDFLOW-114] issue.update assignee on Jira: account id on Cloud, user name on Data Center, @me from /myself", () => {
  it("Cloud sets accountId and Data Center sets name, after the labels and before the status", async () => {
    const cloud = fakeTracker({ "PUT /rest/api/3/issue/OPS-7": { status: 204 }, "PUT /rest/api/3/issue/OPS-7/assignee": { status: 204 }, "GET /rest/api/3/issue/OPS-7?fields=assignee": { status: 200, json: { fields: { assignee: { accountId: "5b10" } } } } });
    const result = await jira(cloud.send).update("OPS-7", { addLabels: ["x"], removeLabels: [], assignee: "5b10", status: null, comment: null });
    expect(cloud.sent.map((entry) => `${entry.method} ${entry.path}`)).toEqual(["PUT /rest/api/3/issue/OPS-7", "PUT /rest/api/3/issue/OPS-7/assignee", "GET /rest/api/3/issue/OPS-7?fields=assignee"]);
    expect(cloud.sent[1]?.body).toEqual({ accountId: "5b10" });
    expect(result.assignee).toBe("5b10");
    const dc = fakeTracker({ "PUT /rest/api/2/issue/OPS-7/assignee": { status: 204 }, "GET /rest/api/2/issue/OPS-7?fields=assignee": { status: 200, json: { fields: { assignee: { name: "bo" } } } } });
    await jira(dc.send, "datacenter").update("OPS-7", { addLabels: [], removeLabels: [], assignee: "bo", status: null, comment: null });
    expect(dc.sent[0]?.body).toEqual({ name: "bo" });
  });

  it("@me reads the connection's own account", async () => {
    const cloud = fakeTracker({ "GET /rest/api/3/myself": { status: 200, json: { accountId: "5b10", displayName: "Bot" } }, "PUT /rest/api/3/issue/OPS-7/assignee": { status: 204 }, "GET /rest/api/3/issue/OPS-7?fields=assignee": { status: 200, json: { fields: { assignee: { accountId: "5b10" } } } } });
    expect((await jira(cloud.send).update("OPS-7", { addLabels: [], removeLabels: [], assignee: "@me", status: null, comment: null })).assignee).toBe("5b10");
    expect(cloud.sent[1]?.body).toEqual({ accountId: "5b10" });
    const dc = fakeTracker({ "GET /rest/api/2/myself": { status: 200, json: { name: "bot", key: "JIRAUSER1" } }, "PUT /rest/api/2/issue/OPS-7/assignee": { status: 204 }, "GET /rest/api/2/issue/OPS-7?fields=assignee": { status: 200, json: { fields: { assignee: { name: "bot" } } } } });
    await jira(dc.send, "datacenter").update("OPS-7", { addLabels: [], removeLabels: [], assignee: "@me", status: null, comment: null });
    expect(dc.sent[1]?.body).toEqual({ name: "bot" });
  });

  it("a user Jira does not accept is ISSUE_ASSIGNEE_REFUSED, never retried, and the status is not changed after it", async () => {
    const { send, sent } = fakeTracker({ "PUT /rest/api/3/issue/OPS-7/assignee": { status: 400, json: { errorMessages: [], errors: { assignee: "User 'x' does not exist." } } } });
    const error = await failure(jira(send).update("OPS-7", { addLabels: [], removeLabels: [], assignee: "x", status: "Done", comment: "c" }));
    expect([error.code, error.retry, error.status]).toEqual(["ISSUE_ASSIGNEE_REFUSED", "never", 400]);
    expect(error.message).toContain("User 'x' does not exist.");
    expect(sent).toHaveLength(1);
  });
});

describe("[TC-PDFLOW-226] Jira reads the assignee back, as GitHub does", () => {
  const change = { addLabels: [], removeLabels: [], assignee: "5b10", status: "Done", comment: "c" };
  it("[TC-PDFLOW-226] a 204 that left the issue assigned to someone else, or to nobody, is ISSUE_ASSIGNEE_REFUSED and nothing after it is done", async () => {
    for (const fields of [{ assignee: { accountId: "someone-else" } }, { assignee: null }, {}]) {
      const { send, sent } = fakeTracker({ "PUT /rest/api/3/issue/OPS-7/assignee": { status: 204 }, "GET /rest/api/3/issue/OPS-7?fields=assignee": { status: 200, json: { fields } } });
      const error = await failure(jira(send).update("OPS-7", change));
      expect([error.code, error.retry]).toEqual(["ISSUE_ASSIGNEE_REFUSED", "never"]);
      // The status and the comment come after the assignee: none was sent.
      expect(sent.map((entry) => `${entry.method} ${entry.path}`)).toEqual(["PUT /rest/api/3/issue/OPS-7/assignee", "GET /rest/api/3/issue/OPS-7?fields=assignee"]);
    }
  });

  it("[TC-PDFLOW-226] Data Center compares the user name", async () => {
    const { send } = fakeTracker({ "PUT /rest/api/2/issue/OPS-7/assignee": { status: 204 }, "GET /rest/api/2/issue/OPS-7?fields=assignee": { status: 200, json: { fields: { assignee: { name: "other" } } } } });
    expect((await failure(jira(send, "datacenter").update("OPS-7", { ...change, assignee: "bo" }))).code).toBe("ISSUE_ASSIGNEE_REFUSED");
  });
});

describe("[TC-PDFLOW-115] a limited tracker: wait as long as it asks, once, then fail with a code the retry can act on", () => {
  const limited = (headers: Record<string, string>, status = 429): Reply => ({ status, headers, json: { message: "API rate limit exceeded" } });

  it("reads how long the tracker asks: Retry-After seconds or date, GitHub's reset time, and what is not a limit", () => {
    const now = 1_800_000_000_000;
    expect(rateLimitWait(429, { "retry-after": "7" }, now)).toEqual({ limited: true, waitMs: 7_000 });
    expect(rateLimitWait(429, { "retry-after": new Date(now + 5_000).toUTCString() }, now)).toEqual({ limited: true, waitMs: 5_000 });
    expect(rateLimitWait(403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(now / 1000 + 12) }, now)).toEqual({ limited: true, waitMs: 13_000 });
    expect(rateLimitWait(403, { "retry-after": "3" }, now)).toEqual({ limited: true, waitMs: 3_000 });
    expect(rateLimitWait(503, { "retry-after": "2" }, now)).toEqual({ limited: true, waitMs: 2_000 });
    expect(rateLimitWait(429, {}, now)).toEqual({ limited: true, waitMs: null });
    // A plain 403 is a refusal; a 503 without a time is an outage.
    expect(rateLimitWait(403, { "x-ratelimit-remaining": "40" }, now).limited).toBe(false);
    expect(rateLimitWait(503, {}, now).limited).toBe(false);
  });

  it("waits what the tracker asked and then succeeds, for find, get and update", async () => {
    const clock = fakeClock();
    const find = fakeTracker({ "GET /repos/acme/app/issues?state=open&sort=created&direction=asc&per_page=30&page=1": (_, n) => (n === 0 ? limited({ "retry-after": "4" }) : { status: 200, json: [] }) });
    expect(await github(find.send, clock).find({ project: "acme/app", labels: [], author: null, jql: null, order: "oldest" })).toBeNull();
    const get = fakeTracker({ "GET /repos/acme/app/issues/47": (_, n) => (n === 0 ? limited({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(clock.now() / 1000 + 9) }, 403) : { status: 200, json: { ...issue47, comments: 0 } }) });
    expect((await github(get.send, clock).get("acme/app#47", { comments: 0, attachments: false })).key).toBe("acme/app#47");
    const update = fakeTracker({ "POST /repos/acme/app/issues/5/comments": (_, n) => (n === 0 ? limited({ "retry-after": "1" }) : { status: 201, json: { id: 3 } }) });
    expect((await github(update.send, clock).update("acme/app#5", { addLabels: [], removeLabels: [], status: null, comment: "hi" })).comment?.id).toBe("3");
    expect(clock.slept).toEqual([4_000, 10_000, 1_000]);
    expect([find.sent.length, ofIssue(get.sent).length, update.sent.length]).toEqual([2, 2, 2]);
  });

  it("fails with ISSUE_TRACKER_RATE_LIMITED when it is still limited after waiting, when the wait is over a minute, and when no time is given", async () => {
    const clock = fakeClock();
    const still = fakeTracker({ "GET /repos/acme/app/issues/47": limited({ "retry-after": "2" }) });
    const error = await failure(github(still.send, clock).get("acme/app#47", { comments: 0, attachments: false }));
    expect([error.code, error.retry, error.status, still.sent.length, clock.slept]).toEqual(["ISSUE_TRACKER_RATE_LIMITED", "policy", 429, 2, [2_000]]);
    const long = fakeClock();
    const far = fakeTracker({ "GET /repos/acme/app/issues/47": limited({ "retry-after": String(ISSUE_RATE_LIMIT_WAIT_MAX_MS / 1000 + 1) }) });
    expect((await failure(github(far.send, long).get("acme/app#47", { comments: 0, attachments: false }))).code).toBe("ISSUE_TRACKER_RATE_LIMITED");
    expect([far.sent.length, long.slept]).toEqual([1, []]);
    const unsaid = fakeClock();
    const silent = fakeTracker({ "GET /repos/acme/app/issues/47": limited({}) });
    const third = await failure(github(silent.send, unsaid).get("acme/app#47", { comments: 0, attachments: false }));
    expect([third.code, silent.sent.length, unsaid.slept]).toEqual(["ISSUE_TRACKER_RATE_LIMITED", 1, []]);
  });

  it("spends at most a minute waiting in all for one step", async () => {
    const clock = fakeClock();
    const { send } = fakeTracker({
      "GET /repos/acme/app/issues/47": (_, n) => (n === 0 ? limited({ "retry-after": "40" }) : { status: 200, json: { ...issue47, comments: 3 } }),
      "GET /repos/acme/app/issues/47/comments?per_page=3&page=1": (_, n) => (n === 0 ? limited({ "retry-after": "30" }) : { status: 200, json: three }),
    });
    const error = await failure(github(send, clock).get("acme/app#47", { comments: 3, attachments: false }));
    expect([error.code, clock.slept]).toEqual(["ISSUE_TRACKER_RATE_LIMITED", [40_000]]);
  });

  it("Jira's 429 with Retry-After is waited for too", async () => {
    const clock = fakeClock();
    const { send } = fakeTracker({ "PUT /rest/api/3/issue/OPS-7/assignee": (_, n) => (n === 0 ? limited({ "retry-after": "5" }) : { status: 204 }), "GET /rest/api/3/issue/OPS-7?fields=assignee": { status: 200, json: { fields: { assignee: { accountId: "5b10" } } } } });
    expect((await jira(send, "cloud", undefined, clock).update("OPS-7", { addLabels: [], removeLabels: [], assignee: "5b10", status: null, comment: null })).assignee).toBe("5b10");
    expect(clock.slept).toEqual([5_000]);
  });
});

describe("[TC-PDFLOW-216] a tracker's own claims bound nothing: comment paging and the step's time", () => {
  it("[TC-PDFLOW-216] reads at most the pages the count asked for needs, plus one, however many comments the tracker claims", async () => {
    // The tracker says 10 million comments and answers every page with one comment: 3 wanted, pages of 3 -> 2 pages at most.
    const answering = fakeTracker({
      "GET /repos/acme/app/issues/47": { status: 200, json: { ...issue47, comments: 10_000_000 } },
      ...Object.fromEntries(Array.from({ length: 50 }, (_, index) => [`GET /repos/acme/app/issues/47/comments?per_page=3&page=${3_333_334 - index}`, { status: 200, json: [comment(index + 1, "2026-12-11T10:00:00Z", `c${index}`)] }])),
    });
    await github(answering.send).get("acme/app#47", { comments: 3, attachments: false });
    expect(ofIssue(answering.sent).length - 1).toBeLessThanOrEqual(Math.ceil(3 / 3) + 1);
  });

  it("[TC-PDFLOW-217] a count that is not true costs the pages the request needs and one more, and no more", async () => {
    const empty = (page: number) => [`GET /repos/acme/app/issues/47/comments?per_page=20&page=${page}`, { status: 200, json: [] }] as const;
    const { send, sent } = fakeTracker({
      "GET /repos/acme/app/issues/47": { status: 200, json: { ...issue47, comments: 600 } },
      ...Object.fromEntries([30, 29, 28, 27, 26, 25].map(empty)),
    });
    const detail = await github(send).get("acme/app#47", { comments: 50, attachments: false });
    expect(detail.comments).toEqual([]);
    expect(ofIssue(sent)).toHaveLength(1 + Math.ceil(50 / 20) + 1);
  });

  it("[TC-PDFLOW-218] sends nothing once the step's time is up, and says so with a code the retry setting acts on", async () => {
    let now = 1_800_000_000_000;
    const clock: TrackerClock = { now: () => now, sleep: async () => undefined };
    const { send, sent } = fakeTracker({
      "GET /repos/acme/app/issues/47": () => {
        now += 61_000;
        return { status: 200, json: { ...issue47, comments: 45 } };
      },
      "GET /repos/acme/app/issues/47/comments?per_page=20&page=3": { status: 200, json: [] },
    });
    const client = issueTrackerClient(tracker("github", "https://api.github.com"), send, 5_000, clock, 1_800_000_000_000 + 60_000);
    const failed = await failure(client?.get("acme/app#47", { comments: 10, attachments: false }) ?? Promise.resolve());
    expect(failed).toMatchObject({ code: "ISSUE_STEP_TIME_UP", retry: "policy" });
    expect(sent).toHaveLength(1);
  });
});

describe("[TC-PDFLOW-220] every string a tracker supplies is capped, not only the bodies", () => {
  // All of an answer stays under the 2 MiB that a step reads of one: past that it is refused as a whole.
  const HUGE = "x".repeat(150_000);

  it("[TC-PDFLOW-220] GitHub: title, labels, state, author, url, comment id, author and time", async () => {
    // Five times as many labels as are kept, each ten times as long as one may be: with `HUGE` ones this answer took gigabytes.
    const label = "x".repeat(2_000);
    const hostile = { ...issue47, title: HUGE, labels: Array.from({ length: 500 }, () => ({ name: label })), state: HUGE, user: { login: HUGE }, html_url: `https://github.com/${HUGE}`, assignee: { login: HUGE } };
    const { send } = fakeTracker({
      "GET /repos/acme/app/issues/47": { status: 200, json: { ...hostile, comments: 1 } },
      "GET /repos/acme/app/issues/47/comments?per_page=10&page=1": { status: 200, json: [{ id: HUGE, created_at: HUGE, user: { login: HUGE }, body: "b" }] },
    });
    const detail = await github(send).get("acme/app#47", { comments: 10, attachments: false });
    expect(detail.title.length).toBe(500);
    expect(detail.labels).toHaveLength(100);
    expect(detail.labels.every((label) => label.length === 200)).toBe(true);
    expect(detail.state.length).toBe(100);
    expect(detail.author?.length).toBe(200);
    expect(detail.assignee?.length).toBe(200);
    // An address cut short is a different address: it is dropped, not shortened.
    expect(detail.url).toBeNull();
    expect(detail.comments[0]?.id.length).toBe(100);
    expect(detail.comments[0]?.author?.length).toBe(200);
    expect(detail.comments[0]?.createdAt?.length).toBe(64);
    expect(JSON.stringify(detail).length).toBeLessThan(40_000);
  });

  it("[TC-PDFLOW-221] Jira: summary, labels, status, reporter, assignee and comment fields", async () => {
    const { send } = fakeTracker({
      "GET /rest/api/3/issue/OPS-1?fields=summary,description,labels,status,reporter,created,updated,assignee": {
        status: 200,
        json: { key: "OPS-1", fields: { summary: HUGE, description: null, labels: [HUGE, HUGE], status: { name: HUGE }, reporter: { displayName: HUGE }, assignee: { displayName: HUGE } } },
      },
    });
    const detail = await jira(send).get("OPS-1", { comments: 0, attachments: false });
    expect(detail.title.length).toBe(500);
    expect(detail.labels.map((label) => label.length)).toEqual([200, 200]);
    expect(detail.state.length).toBe(100);
    expect(detail.author?.length).toBe(200);
    expect(detail.assignee?.length).toBe(200);
  });
});

describe("[TC-PDFLOW-222] an attachment reference is an https address of the connection's own host, and a name is only a name", () => {
  const BIDI = "\u202e";

  it("[TC-PDFLOW-222] attachmentsIn keeps only https links, stores the normalised address and cleans a name that decodes to a path", () => {
    const text = [
      `https://github.com/user-attachments/files/9/..%2F..%2Fx%0A${encodeURIComponent(BIDI)}.txt`,
      "http://github.com/user-attachments/files/9/plain.txt",
      "https://GitHub.com:443/user-attachments/files/9/Kept.TXT?a=1#frag",
      `https://github.com/user-attachments/files/9/raw${BIDI}name.txt`,
    ].join("\n");
    const found = attachmentsIn(text, "https://github.com", "description", null);
    // The plain http link and the one with a raw direction character are not kept; the rest are the parsed, normalised address.
    expect(found.map((entry) => [entry.name, entry.ref])).toEqual([
      ["x.txt", "https://github.com/user-attachments/files/9/..%2F..%2Fx%0A%E2%80%AE.txt"],
      ["Kept.TXT", "https://github.com/user-attachments/files/9/Kept.TXT?a=1#frag"],
    ]);
  });

  it("[TC-PDFLOW-223] a name of ../../x, a newline and U+202E comes out as x, on both trackers, and a raw reference with such a character is dropped", () => {
    const entry = (name: string, ref: string) => ({ name, size: null, mediaType: null, ref, source: "issue" as const, commentId: null });
    const capped = capAttachments([
      entry(`../../x\n${BIDI}`, "https://example.test/a"),
      entry("C:\\temp\\y.txt", "https://example.test/b"),
      entry("ok", `https://example.test/c${BIDI}`),
      entry("ok", "https://example.test/d\n"),
      entry("ok", "http://example.test/e"),
      entry("ok", "https://user:pass@example.test/f"),
      entry("ok", `https://example.test/${"p".repeat(ISSUE_GET_LIMITS.attachmentRef)}`),
      entry("", "https://Example.TEST:443/g/../h"),
    ]);
    expect(capped.attachments.map((item) => [item.name, item.ref])).toEqual([
      ["x", "https://example.test/a"],
      ["y.txt", "https://example.test/b"],
      ["attachment", "https://example.test/h"],
    ]);
    expect(capped.omitted).toBe(5);
  });

  it("[TC-PDFLOW-224] GitHub decides what is its own from the connection, not from the address in the answer", async () => {
    const own = "https://github.com/user-attachments/files/1/own.log";
    const other = "https://evil.example/user-attachments/files/1/theirs.log";
    const { send } = fakeTracker({
      "GET /repos/acme/app/issues/47": { status: 200, json: { ...issue47, html_url: "https://evil.example/acme/app/issues/47", body: `${own}\n${other}`, comments: 0 } },
    });
    const detail = await github(send).get("acme/app#47", { comments: 0, attachments: true });
    expect(detail.attachments?.map((item) => item.ref)).toEqual([own]);
  });

  it("[TC-PDFLOW-225] Jira keeps an attachment only when its address is on the connection's own origin", async () => {
    const { send } = fakeTracker({
      "GET /rest/api/3/issue/OPS-1?fields=summary,description,labels,status,reporter,created,updated,assignee,attachment": {
        status: 200,
        json: { key: "OPS-1", fields: { summary: "s", description: null, attachment: [
          { filename: "a.png", content: "https://acme.atlassian.net/rest/api/3/attachment/content/1" },
          { filename: "b.png", content: "https://evil.example/rest/api/3/attachment/content/2" },
        ] } },
      },
    });
    const detail = await jira(send).get("OPS-1", { comments: 0, attachments: true });
    expect(detail.attachments?.map((item) => item.name)).toEqual(["a.png"]);
  });
});
