import { afterAll, afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { FakeComments, type FakePerson } from "../issue-trackers/comments.fixture";
import { closeHarnesses, definition, dropSchema, issueHarness, MIN, ORG, OWNER, type FakeIssue, type IssueHarness, type Json, queueFlow } from "./issue-flow.fixture";

/** `issue.find` with `lastCommentBy` and `quietMinutes`: which issues their last comment lets through, what it costs, and what it says when it stopped. */

setDefaultTimeout(20_000);
afterEach(closeHarnesses);
afterAll(dropSchema);

const DAY = 86_400_000;
const ME: FakePerson = { id: "flow-account", name: "Flow" };
const HANA: FakePerson = { id: "hana", name: "Hana Kim" };
const ROBOT: FakePerson = { id: "ci-helper[bot]", name: "CI helper", app: true };
const KINDS = ["github", "jira"] as const;
type Kind = (typeof KINDS)[number];

interface Bench {
  h: IssueHarness;
  said: FakeComments;
  kind: Kind;
  key: (number: number) => string;
  /** Issue `number`, made `number` minutes after a day ago, with comments that old; the newest comment moves the issue's time, as a tracker's does. */
  issue(number: number, comments?: Array<[FakePerson | null, number]>, extra?: Partial<FakeIssue>): FakeIssue;
  /** Requests for comments since the last time this was asked, by issue. */
  reads(): string[];
}

async function bench(kind: Kind): Promise<Bench> {
  const h = await issueHarness();
  const said = new FakeComments();
  said.me = ME;
  const github = h.github.answer.bind(h.github);
  const wire = h.github.wire.bind(h.github);
  h.github.wire = (issue) => ({ ...wire(issue), comments: said.count(issue.key) });
  h.github.answer = (sent) => said.github(sent.method, sent.path, sent.query) ?? github(sent);
  const jira = h.jira.answer.bind(h.jira);
  h.jira.answer = (sent) => said.jira(sent.method, sent.path, sent.query) ?? jira(sent);
  const key = (number: number): string => (kind === "github" ? `acme/app#${number}` : `OPS-${number}`);
  return {
    h, said, kind, key,
    issue(number, comments = [], extra = {}) {
      const made = h[kind].add(number, h.clock.now - DAY + number * MIN, extra);
      for (const [by, ago] of comments) {
        said.say(made.key, by, h.clock.now - ago);
        made.updated = Math.max(made.updated, h.clock.now - ago);
      }
      return made;
    },
    reads: () => said.read.splice(0),
  };
}

const config = (b: Bench, find: Json): Json => ({ connection: b.kind, ...(b.kind === "github" ? { project: "acme/app" } : {}), ...find });

interface Found {
  branch: string | null;
  output: Json;
  status: string | undefined;
  code: string | null;
  subject: string | null;
}

async function find(b: Bench, settings: Json, options: { dryRun?: boolean } = {}): Promise<Found> {
  const nodes = [{ id: "find", type: "issue.find", config: config(b, settings) }];
  const run = await b.h.start((await b.h.service.create(ORG, OWNER, definition(nodes, [["start", "find"]]))).id, options.dryRun ? { dryRun: true } : {});
  const step = await b.h.step(run, "find");
  return { branch: step?.branch ?? null, output: (step?.output ?? {}) as Json, status: step?.status, code: step?.code ?? null, subject: (await b.h.run(run)).subjectKey };
}

for (const kind of KINDS) {
  describe(`[TC-PDAUTO-650] ${kind}: only an issue whose last comment somebody else wrote, or the connection`, () => {
    it("[TC-PDAUTO-650] others, connection, and neither for an issue without a comment or with apps' alone", async () => {
      const b = await bench(kind);
      b.issue(1);
      b.issue(2, [[ROBOT, 30 * MIN]]);
      b.issue(3, [[HANA, 40 * MIN], [ME, 30 * MIN]]);
      b.issue(4, [[ME, 40 * MIN], [HANA, 30 * MIN], [ROBOT, 20 * MIN]]);
      const others = await find(b, { lastCommentBy: "others" });
      expect(others).toMatchObject({ branch: "found", subject: b.key(4), output: { key: b.key(4), connectionAccount: "flow-account", lastComment: { authorId: "hana", byApp: false, byConnection: false } } });
      expect(others.output.lastComment).not.toHaveProperty("body");
      const own = await find(b, { lastCommentBy: "connection" });
      expect(own).toMatchObject({ branch: "found", output: { key: b.key(3), lastComment: { authorId: "flow-account", byConnection: true } } });
    });

    it("[TC-PDAUTO-650] quietMinutes: the last comment is that old, to the minute, and an issue nobody commented on is not quiet", async () => {
      const b = await bench(kind);
      b.issue(1);
      b.issue(2, [[HANA, 60 * MIN], [HANA, 10 * MIN - 1_000]]);
      expect(await find(b, { quietMinutes: 10 })).toMatchObject({ branch: "none", output: { found: false } });
      b.issue(3, [[HANA, 10 * MIN]]);
      expect(await find(b, { quietMinutes: 10, lastCommentBy: "others" })).toMatchObject({ branch: "found", output: { key: b.key(3) } });
      // An app's comment a moment ago does not make the issue loud again.
      b.issue(4, [[HANA, 30 * MIN], [ROBOT, 1 * MIN]]);
      expect((await find(b, { quietMinutes: 20 })).output.key).toBe(b.key(4));
    });

    it("[TC-PDAUTO-650] without either setting it reads no comment, asks for no account and says nothing of them", async () => {
      const b = await bench(kind);
      b.issue(1, [[ME, MIN]]);
      const { output } = await find(b, {});
      expect(output.key).toBe(b.key(1));
      for (const name of ["lastComment", "connectionAccount", "skipped"]) expect(output).not.toHaveProperty(name);
      expect([b.reads(), b.said.accountsAsked]).toEqual([[], 0]);
    });

    it("[TC-PDAUTO-650] a find that only looks, one beside skip, and a trial run read the same", async () => {
      const b = await bench(kind);
      b.issue(1, [[ME, 30 * MIN]]);
      b.issue(2, [[HANA, 30 * MIN]]);
      b.issue(3, [[HANA, 30 * MIN]]);
      const by = { lastCommentBy: "others" };
      expect(await find(b, { ...by, peek: true })).toMatchObject({ branch: "found", subject: null, output: { key: b.key(2), lastComment: { authorId: "hana" } } });
      expect(await find(b, by, { dryRun: true })).toMatchObject({ branch: "found", output: { key: b.key(2), connectionAccount: "flow-account" } });
      expect(await find(b, { ...by, skip: { held: "any" } })).toMatchObject({ branch: "found", output: { key: b.key(2), lastComment: { authorId: "hana" } } });
    });

    it("[TC-PDAUTO-650] reads comments thirty times in one search, says that there may be more, and gets further the next time", async () => {
      const b = await bench(kind);
      for (let n = 1; n <= 34; n++) b.issue(n, [[ME, 30 * MIN]]);
      b.issue(35, [[HANA, 30 * MIN]]);
      const first = await find(b, { lastCommentBy: "others" });
      expect(first).toMatchObject({ status: "succeeded", branch: "none", output: { found: false, skipped: { boundReached: true, filtered: 30 } } });
      expect(b.reads()).toHaveLength(30);
      // What did not change is not read again: the reads go to the issues the last search did not get to.
      expect((await find(b, { lastCommentBy: "others" })).output.key).toBe(b.key(35));
      expect(b.reads()).toEqual([31, 32, 33, 34, 35].map(b.key));
      // An issue that changed is.
      b.said.say(b.key(7), HANA, b.h.clock.now - 5 * MIN);
      b.h[kind].issues.find((issue) => issue.key === b.key(7))!.updated = b.h.clock.now - 5 * MIN;
      expect((await find(b, { lastCommentBy: "others" })).output.key).toBe(b.key(7));
      expect(b.reads()).toEqual([b.key(7)]);
    });

    it("[TC-PDAUTO-650] thirty issues that do not fit and no more: none, and nothing left unsaid", async () => {
      const b = await bench(kind);
      for (let n = 1; n <= 30; n++) b.issue(n, [[ME, 30 * MIN]]);
      expect((await find(b, { lastCommentBy: "others" })).output).toEqual({ found: false });
      expect(b.reads()).toHaveLength(30);
    });

    it("[TC-PDAUTO-650] beside skip, an issue a run holds is passed over before its comments are read", async () => {
      const b = await bench(kind);
      b.issue(1, [[HANA, 30 * MIN]]);
      b.issue(2, [[ME, 30 * MIN]]);
      await b.h.start((await b.h.service.create(ORG, OWNER, queueFlow({}, { kind }))).id);
      const { output } = await find(b, { lastCommentBy: "others", skip: { held: "any" } });
      expect(output).toMatchObject({ found: false, skipped: { total: 1, reasons: { held: 1 }, keys: [{ key: b.key(1), reason: "held" }] } });
      expect(output.skipped).not.toHaveProperty("boundReached");
      expect(b.reads()).toEqual([b.key(2)]);
    });

    it("[TC-PDAUTO-650] an issue that changed within the last minute is read again, for the tracker's time may not show a second comment", async () => {
      const b = await bench(kind);
      const issue = b.issue(1, [[ME, 10_000]]);
      expect((await find(b, { lastCommentBy: "others" })).branch).toBe("none");
      b.said.say(issue.key, HANA, b.h.clock.now - 9_500);
      expect((await find(b, { lastCommentBy: "others" })).branch).toBe("found");
    });
  });

  describe(`[TC-PDAUTO-649] ${kind}: a find that cannot tell whose a comment is`, () => {
    it("[TC-PDAUTO-649] lastCommentBy fails with ISSUE_ACCOUNT_UNKNOWN, takes nothing and looks for nothing; quietMinutes alone goes on", async () => {
      const b = await bench(kind);
      b.said.me = 403;
      b.issue(1, [[HANA, 30 * MIN]]);
      for (const lastCommentBy of ["others", "connection"]) {
        expect(await find(b, { lastCommentBy, quietMinutes: 1 })).toMatchObject({ status: "failed", code: "ISSUE_ACCOUNT_UNKNOWN", subject: null });
      }
      expect(b.reads()).toEqual([]);
      expect(b.h[kind].sent.every((sent) => /\/(user|myself)$/.test(sent.path))).toBe(true);
      expect(await find(b, { quietMinutes: 10 })).toMatchObject({ branch: "found", output: { key: b.key(1), connectionAccount: null, lastComment: { byConnection: null } } });
    });

    it("[TC-PDAUTO-649] issue.get goes on in the same place", async () => {
      const b = await bench(kind);
      b.said.me = 403;
      b.issue(1, [[ME, 30 * MIN]]);
      const run = await b.h.start((await b.h.service.create(ORG, OWNER, definition([{ id: "get", type: "issue.get", config: { connection: kind, issue: b.key(1) } }], [["start", "get"]]))).id);
      expect(await b.h.step(run, "get")).toMatchObject({ status: "succeeded", output: { connectionAccount: null, comments: [{ byConnection: null }], lastComment: { byConnection: null } } });
    });
  });
}

describe("[TC-PDAUTO-650] github: what was read before is used only while the issue says it is as it was", () => {
  it("[TC-PDAUTO-650] a comment deleted without moving the issue's time is not remembered as the last one", async () => {
    const b = await bench("github");
    const issue = b.issue(1, [[HANA, 60 * MIN], [ME, 30 * MIN]]);
    expect((await find(b, { lastCommentBy: "others" })).branch).toBe("none");
    b.said.byIssue.set(issue.key, (b.said.byIssue.get(issue.key) ?? []).slice(0, 1));
    expect(await find(b, { lastCommentBy: "others" })).toMatchObject({ branch: "found", output: { lastComment: { authorId: "hana" } } });
  });
});

describe("[TC-PDAUTO-648] what a later step makes of a last comment", () => {
  const after = (message: string): Json =>
    definition([{ id: "get", type: "issue.get", config: { connection: "github", issue: "acme/app#1" } }, { id: "tell", type: "notify", config: { title: "Read", message } }], [["start", "get"], ["get", "tell"]]);
  const told = async (b: Bench, message: string): Promise<{ status: string | undefined; code: string | null | undefined; message: string | undefined }> => {
    const before = b.h.notes.length;
    const run = await b.h.start((await b.h.service.create(ORG, OWNER, after(message))).id);
    const step = await b.h.step(run, "tell");
    const note = b.h.notes.slice(before).find((each) => JSON.stringify(each).includes("Read"));
    return { status: step?.status, code: step?.code, message: note ? JSON.stringify(note) : undefined };
  };

  it("[TC-PDAUTO-648] a comment's words and its author's name are text, and never a template again", async () => {
    const b = await bench("github");
    b.issue(1);
    b.said.say(b.key(1), { id: "{{ nodes.get.output.url }}" }, b.h.clock.now - MIN, "{{ nodes.get.output.url }} 🗂");
    const tell = await told(b, "by {{ nodes.get.output.lastComment.author }}: {{ nodes.get.output.comments.0.body }}");
    expect(tell.status).toBe("succeeded");
    expect(tell.message).toContain("by {{ nodes.get.output.url }}: {{ nodes.get.output.url }} 🗂");
  });

  it("[TC-PDAUTO-648] without a comment every part of the last one is an empty text, in a message and in a condition", async () => {
    const b = await bench("github");
    b.issue(1);
    expect(await told(b, "last: [{{ nodes.get.output.lastComment.id }}] by [{{ nodes.get.output.lastComment.author }}]")).toMatchObject({ status: "succeeded", message: expect.stringContaining("last: [] by []") });
    const asks = (left: string): Json =>
      definition(
        [
          { id: "get", type: "issue.get", config: { connection: "github", issue: b.key(1) } },
          { id: "any", type: "condition", config: { left: `[${left}]`, op: "eq", right: "[]" } },
        ],
        [["start", "get"], ["get", "any"]],
      );
    const branch = async (): Promise<string | null | undefined> => {
      const run = await b.h.start((await b.h.service.create(ORG, OWNER, asks("{{ nodes.get.output.lastComment.id }}"))).id);
      return (await b.h.step(run, "any"))?.branch;
    };
    expect(await branch()).toBe("true");
    b.said.say(b.key(1), HANA, b.h.clock.now - MIN);
    expect(await branch()).toBe("false");
  });
});
