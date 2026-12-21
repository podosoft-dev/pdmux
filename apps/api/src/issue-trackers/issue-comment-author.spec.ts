import { describe, expect, it } from "bun:test";

import { wellFormed } from "../common/text-cut";
import type { ResolvedConnection } from "../http-connections/http-connections.service";
import type { EgressRequest, EgressResponse } from "../http-connections/http-egress";
import { FakeComments, type FakePerson } from "./comments.fixture";
import { issueTrackerClient, TrackerMemory, type IssueTrackerClient } from "./index";

/** Whose the comments of an issue are: the account behind each, the apps', the connection's own, and the last one that counts. */

const T0 = Date.parse("2026-12-20T09:00:00Z");
const MIN = 60_000;
const KEY = { github: "acme/app#7", jira: "OPS-7" } as const;
type Kind = keyof typeof KEY;

const ME: FakePerson = { id: "flow-account", name: "Flow" };
const HANA: FakePerson = { id: "hana", name: "Hana Kim" };
const ROBOT: FakePerson = { id: "ci-helper[bot]", name: "CI helper", app: true };

function connection(kind: Kind, overrides: Partial<ResolvedConnection> = {}): ResolvedConnection {
  return {
    id: "c1", name: kind, target: { origin: kind === "github" ? "https://api.github.com" : "https://acme.atlassian.net", basePath: "" }, methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    headers: { authorization: "Bearer s3cret" }, internal: false, kind, deployment: kind === "jira" ? "cloud" : null, siteUrl: null, ...overrides,
  };
}

/** What the last comment is when there is none: every part, so that a template naming one reads an empty text. */
const NO_COMMENT = { id: null, author: null, authorId: null, byApp: null, byConnection: null, createdAt: null };

interface Bench {
  comments: FakeComments;
  clock: { now: number };
  memory: TrackerMemory;
  /** A client as one step gets it: new each time, over what the server remembers. */
  client(overrides?: Partial<ResolvedConnection>): IssueTrackerClient;
}

function bench(kind: Kind): Bench {
  const comments = new FakeComments();
  comments.me = ME;
  const clock = { now: T0 };
  const memory = new TrackerMemory();
  const send = async (request: EgressRequest): Promise<EgressResponse> => {
    const { pathname, searchParams } = request.url;
    const asked = kind === "github" ? comments.github(request.method, pathname, searchParams) : comments.jira(request.method, pathname, searchParams);
    const issue = kind === "github"
      ? { number: 7, title: "One", body: "", html_url: "https://github.com/acme/app/issues/7", state: "open", labels: [], user: { login: "octo", type: "User" }, assignee: { login: "hana" }, assignees: [{ login: "hana" }], comments: comments.count(KEY.github), created_at: "2026-12-19T00:00:00Z", updated_at: "2026-12-19T00:00:00Z" }
      : { id: "7", key: "OPS-7", fields: { summary: "One", description: null, labels: [], status: { name: "To Do" }, reporter: { displayName: "Octo", accountId: "acc-octo", name: "octo" }, assignee: { displayName: "Hana Kim", accountId: "acc-hana", name: "hana" } } };
    const { status, json } = asked ?? { status: 200, json: issue };
    return { status, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(json)), truncated: false, address: "203.0.113.1" };
  };
  return {
    comments, clock, memory,
    client(overrides = {}) {
      const made = issueTrackerClient(connection(kind, overrides), send, 5_000, { now: () => clock.now, sleep: async () => undefined }, null, memory);
      if (!made) throw new Error("no client");
      return made;
    },
  };
}

const get = (b: Bench, kind: Kind, comments = 10, overrides: Partial<ResolvedConnection> = {}) => b.client(overrides).get(KEY[kind], { comments, attachments: false });

for (const kind of ["github", "jira"] as const) {
  describe(`[TC-PDAUTO-648] ${kind}: issue.get says whose each comment is`, () => {
    it("[TC-PDAUTO-648] the account, whether an app wrote it and whether the connection did, and the last comment that is not an app's", async () => {
      const b = bench(kind);
      b.comments.say(KEY[kind], HANA, T0 - 30 * MIN);
      const own = b.comments.say(KEY[kind], ME, T0 - 20 * MIN, "{{ nodes.x.output.y }}");
      b.comments.say(KEY[kind], ROBOT, T0 - 10 * MIN);
      const issue = await get(b, kind);
      expect(issue.comments.map(({ author, authorId, byApp, byConnection }) => [author, authorId, byApp, byConnection])).toEqual(
        kind === "github"
          ? [["hana", "hana", false, false], ["flow-account", "flow-account", false, true], ["ci-helper[bot]", "ci-helper[bot]", true, false]]
          : [["Hana Kim", "hana", false, false], ["Flow", "flow-account", false, true], ["CI helper", "ci-helper[bot]", true, false]],
      );
      const at = issue.comments[1]?.createdAt ?? "";
      expect(Date.parse(at)).toBe(T0 - 20 * MIN);
      // Who and when, and no words: a message that names the last comment does not quote a stranger.
      expect(issue.lastComment).toEqual({ id: String(own.id), author: kind === "github" ? "flow-account" : "Flow", authorId: "flow-account", byApp: false, byConnection: true, createdAt: at });
      expect(issue).toMatchObject({ connectionAccount: "flow-account", authorId: kind === "github" ? "octo" : "acc-octo", assigneeId: kind === "github" ? "hana" : "acc-hana" });
    });

    it("[TC-PDAUTO-648] without any comment the last one is there with every part null; with no comments asked for it is left out, because none was looked at", async () => {
      const b = bench(kind);
      const none = await get(b, kind);
      expect(none.lastComment).toEqual(NO_COMMENT);
      b.comments.say(KEY[kind], HANA, T0);
      const read = b.comments.read.length;
      const unread = await get(b, kind, 0);
      expect(unread).not.toHaveProperty("lastComment");
      expect(unread.connectionAccount).toBe("flow-account");
      expect(b.comments.read).toHaveLength(read);
    });

    it("[TC-PDAUTO-648] looks behind apps' comments among the newest ten, and no further", async () => {
      const b = bench(kind);
      const person = b.comments.say(KEY[kind], HANA, T0 - 60 * MIN);
      for (let n = 1; n <= 9; n++) b.comments.say(KEY[kind], ROBOT, T0 - (60 - n) * MIN);
      // Only the newest one is wanted, and it is an app's: the last of a person's is still found.
      const one = await get(b, kind, 1);
      expect(one.comments.map((each) => each.byApp)).toEqual([true]);
      expect(one.lastComment?.id).toBe(String(person.id));
      // An eleventh comment: the person's is no longer among the newest ten.
      b.comments.say(KEY[kind], ROBOT, T0);
      expect((await get(b, kind, 1)).lastComment).toEqual(NO_COMMENT);
      expect((await get(b, kind, 10)).lastComment).toEqual(NO_COMMENT);
    });

    it("[TC-PDAUTO-648] a connection that is an app itself: its own comment is the last one, another app's is not", async () => {
      const b = bench(kind);
      const self: FakePerson = { id: "flow[bot]", name: "Flow", app: true };
      b.comments.me = self;
      b.comments.say(KEY[kind], HANA, T0 - 20 * MIN);
      const own = b.comments.say(KEY[kind], self, T0 - 10 * MIN);
      b.comments.say(KEY[kind], ROBOT, T0);
      expect((await get(b, kind)).lastComment).toMatchObject({ id: String(own.id), byApp: true, byConnection: true });
    });

    it("[TC-PDAUTO-648] the account's letter case does not matter, and a comment without an author is nobody's", async () => {
      const b = bench(kind);
      b.comments.say(KEY[kind], null, T0 - MIN);
      b.comments.say(KEY[kind], { ...ME, id: "Flow-Account" }, T0);
      const issue = await get(b, kind);
      expect(issue.comments.map((each) => [each.authorId, each.byConnection])).toEqual([[null, false], ["Flow-Account", true]]);
    });

    it("[TC-PDAUTO-648] asks whose the connection is once in ten minutes, and again when its credentials change", async () => {
      const b = bench(kind);
      await get(b, kind);
      b.clock.now += 9 * MIN;
      await get(b, kind);
      expect(b.comments.accountsAsked).toBe(1);
      b.comments.me = HANA;
      expect((await get(b, kind, 10, { headers: { authorization: "Bearer another" } })).connectionAccount).toBe("hana");
      expect((await get(b, kind)).connectionAccount).toBe("flow-account");
      b.clock.now += MIN;
      expect((await get(b, kind)).connectionAccount).toBe("hana");
      expect(b.comments.accountsAsked).toBe(3);
    });
  });

  describe(`[TC-PDAUTO-649] ${kind}: an account that cannot be read is said as not known`, () => {
    for (const status of [401, 403, 503]) {
      it(`[TC-PDAUTO-649] ${status}: the issue is read, and whose its comments are is null, not somebody else's`, async () => {
        const b = bench(kind);
        b.comments.me = status;
        b.comments.say(KEY[kind], ME, T0);
        const issue = await get(b, kind);
        expect(issue.connectionAccount).toBeNull();
        expect(issue.comments.map((each) => [each.authorId, each.byConnection])).toEqual([["flow-account", null]]);
        expect(issue.lastComment).toMatchObject({ authorId: "flow-account", byConnection: null });
        expect(await b.client().account()).toMatchObject({ id: null, retry: status === 503 ? "policy" : "never" });
      });
    }

    it("[TC-PDAUTO-649] a refusal is asked again after a minute, and an outage at the next step", async () => {
      const b = bench(kind);
      b.comments.me = 403;
      await get(b, kind);
      await get(b, kind);
      expect(b.comments.accountsAsked).toBe(1);
      b.comments.me = ME;
      b.clock.now += MIN;
      expect((await get(b, kind)).connectionAccount).toBe("flow-account");

      const down = bench(kind);
      down.comments.me = 503;
      await get(down, kind);
      down.comments.me = ME;
      expect((await get(down, kind)).connectionAccount).toBe("flow-account");
    });
  });
}

describe("[TC-PDAUTO-648] Jira Data Center and long names", () => {
  it("[TC-PDAUTO-648] Data Center names an account by its user name and says nothing of apps", async () => {
    const b = bench("jira");
    b.comments.say(KEY.jira, ROBOT, T0);
    const issue = await get(b, "jira", 10, { deployment: "datacenter" });
    expect(issue).toMatchObject({ connectionAccount: "flow-account", authorId: "octo", assigneeId: "hana" });
    expect(issue.lastComment).toMatchObject({ authorId: "ci-helper[bot]", byApp: false, byConnection: false });
  });

  it("[TC-PDAUTO-648] a name is cut between characters, wherever the cut falls", async () => {
    for (const pad of ["", "a"]) {
      const b = bench("jira");
      b.comments.say(KEY.jira, { id: "hana", name: pad + "🗂".repeat(400) }, T0);
      const { lastComment } = await get(b, "jira");
      const name = lastComment?.author ?? "";
      expect(name.length).toBeGreaterThan(0);
      expect(name.length).toBeLessThan(800);
      expect(wellFormed(name)).toBe(name);
    }
  });
});

describe("[TC-PDAUTO-648] the last comment by itself, for a step that compares it with what it remembers", () => {
  it("[TC-PDAUTO-648] GitHub reads one page for ten comments and two at most for more, and none for an issue without any", async () => {
    const b = bench("github");
    const reads = (): number => b.comments.read.splice(0).length;
    expect([await b.client().lastComment({ key: KEY.github, commentCount: 0 }), reads()]).toEqual([null, 0]);
    const person = b.comments.say(KEY.github, HANA, T0);
    expect((await b.client().lastComment({ key: KEY.github, commentCount: 1 }))?.valueOf()).toMatchObject({ id: String(person.id) });
    expect(reads()).toBe(1);
    for (let n = 0; n < 20; n++) b.comments.say(KEY.github, ROBOT, T0 + n * MIN);
    expect([await b.client().lastComment({ key: KEY.github, commentCount: 21 }), reads()]).toEqual([null, 2]);
    // Two reads may be needed and one is left: none is sent, and nothing is claimed about the issue.
    expect([await b.client().lastComment({ key: KEY.github, commentCount: 21 }, { left: 1 }), reads()]).toEqual(["unread", 0]);
  });
});

describe("[TC-PDAUTO-688] Jira comments of one moment", () => {
  for (const tiesNewestFirst of [true, false]) {
    it(`[TC-PDAUTO-688] keep the order they were written in, whichever way Jira puts a tie (${tiesNewestFirst ? "newest" : "oldest"} first)`, async () => {
      const b = bench("jira");
      b.comments.tiesNewestFirst = tiesNewestFirst;
      // 998 to 1001 would be out of order as text.
      b.comments.startAt(998);
      const early = b.comments.say(KEY.jira, HANA, T0 - 1);
      const same = [b.comments.say(KEY.jira, ME, T0), b.comments.say(KEY.jira, HANA, T0), b.comments.say(KEY.jira, ME, T0)];
      const issue = await get(b, "jira");
      expect(issue.comments.map((comment) => comment.id)).toEqual([early, ...same].map((comment) => String(comment.id)));
      expect(issue.lastComment?.id).toBe(String(same[2]?.id));
      expect(await b.client().lastComment({ key: KEY.jira })).toMatchObject({ id: String(same[2]?.id), byConnection: true });
    });
  }
});
