import { afterAll, afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { closeHarnesses, definition, dropSchema, issueHarness, MIN, ORG, OWNER, queueFlow, type FakeIssue, type IssueHarness, type Json } from "./issue-flow.fixture";

/** `issue.find` with `withoutLabels` and `fromMembers`: which issues it does not take, and what it says when it looked at no other. */

setDefaultTimeout(20_000);
afterEach(closeHarnesses);
afterAll(dropSchema);

const DAY = 86_400_000;
const NEW = { peek: true, recentMinutes: 30 };
type Kind = "github" | "jira";

const flow = (find: Json, kind: Kind): Json =>
  definition([{ id: "find", type: "issue.find", config: { connection: kind, ...(kind === "github" ? { project: "acme/app" } : {}), ...find } }], [["start", "find"]]);

async function find(h: IssueHarness, config: Json, options: { kind?: Kind; dryRun?: boolean } = {}): Promise<{ branch: string | null; output: Json; status?: string; code: string | null; message: string; subject: string | null }> {
  const run = await h.start((await h.service.create(ORG, OWNER, flow(config, options.kind ?? "github"))).id, options.dryRun ? { dryRun: true } : {});
  const step = await h.step(run, "find");
  return { branch: step?.branch ?? null, output: (step?.output ?? {}) as Json, status: step?.status, code: step?.code ?? null, message: step?.message ?? "", subject: (await h.run(run)).subjectKey };
}

/** The keys a find takes when the ones it took before are closed, in order. */
async function taken(h: IssueHarness, config: Json, issues: FakeIssue[]): Promise<string[]> {
  const keys: string[] = [];
  for (;;) {
    const { output } = await find(h, config);
    if (output.found !== true) return keys;
    keys.push(String(output.key));
    issues.find((issue) => issue.key === output.key)!.closed = true;
  }
}

/** Issues 1, 2, 3 … made a minute apart, the oldest first. */
const add = (h: IssueHarness, from: number, count: number, extra: Partial<FakeIssue>): FakeIssue[] =>
  Array.from({ length: count }, (_, n) => h.github.add(from + n, h.clock.now - DAY + (from + n) * MIN, extra));

describe("[TC-PDAUTO-436] GitHub: an issue that carries a label to leave out is passed by", () => {
  it("[TC-PDAUTO-436] takes the next one, whatever the label's case, and one without any label", async () => {
    const h = await issueHarness();
    const issues = [
      ...add(h, 1, 1, { labels: ["bug", "On Hold"] }),
      ...add(h, 2, 1, { labels: ["DONE"] }),
      ...add(h, 3, 1, { labels: ["bug"] }),
      ...add(h, 4, 1, {}),
      ...add(h, 5, 1, { labels: ["on hold too"] }),
    ];
    expect(await find(h, { withoutLabels: ["ON hold", "done"] })).toMatchObject({ branch: "found", subject: "acme/app#3" });
    expect(await taken(h, { withoutLabels: ["ON hold", "done"] }, issues)).toEqual(["acme/app#3", "acme/app#4", "acme/app#5"]);
  });

  it("[TC-PDAUTO-436] goes on to the next page when a whole one is left out", async () => {
    const h = await issueHarness();
    add(h, 1, 30, { labels: ["hold"] });
    add(h, 31, 1, {});
    expect(await find(h, { withoutLabels: ["hold"] })).toMatchObject({ branch: "found", output: { key: "acme/app#31" } });
    expect(h.github.sent.map((sent) => sent.query.get("page"))).toEqual(["1", "2"]);
  });

  it("[TC-PDAUTO-436] asks GitHub the same with it as without it, and without it takes the same issue as before", async () => {
    const h = await issueHarness();
    add(h, 1, 1, { labels: ["bug", "hold"], association: "NONE" });
    const before = await find(h, { labels: ["bug"], author: "octo" });
    expect(before).toMatchObject({ branch: "found", output: { key: "acme/app#1" } });
    expect(before.output).not.toHaveProperty("skipped");
    const asked = h.github.sent.map((sent) => sent.query.toString());
    expect(asked).toEqual(["state=open&labels=bug&creator=octo&sort=created&direction=asc&per_page=30&page=1"]);
    expect((await find(h, { labels: ["bug"], author: "octo", withoutLabels: ["hold"], fromMembers: true })).output).toEqual({ found: false });
    expect(h.github.sent.slice(1).map((sent) => sent.query.toString())).toEqual(asked);
  });
});

describe("[TC-PDAUTO-437] GitHub: only issues the owner or a member of the organization opened", () => {
  it("[TC-PDAUTO-437] an outside collaborator's, a contributor's and a stranger's are passed by", async () => {
    const h = await issueHarness();
    const issues = (["NONE", "COLLABORATOR", "MEMBER", "CONTRIBUTOR", "FIRST_TIMER", "OWNER", "FIRST_TIME_CONTRIBUTOR", "MANNEQUIN"] as const).flatMap((association, n) => add(h, n + 1, 1, { association }));
    expect(await taken(h, { fromMembers: true }, issues)).toEqual(["acme/app#3", "acme/app#6"]);
    for (const config of [{}, { fromMembers: false }]) expect((await find(h, config)).output.key).toBe("acme/app#1");
  });

  it("[TC-PDAUTO-437] a member's issue with a label to leave out is passed by too", async () => {
    const h = await issueHarness();
    add(h, 1, 1, { association: "MEMBER", labels: ["hold"] });
    add(h, 2, 1, { association: "NONE" });
    add(h, 3, 1, { association: "MEMBER" });
    expect((await find(h, { fromMembers: true, withoutLabels: ["hold"] })).output.key).toBe("acme/app#3");
  });
});

describe("[TC-PDAUTO-438] both hold for a find that only looks, and beside skip", () => {
  const both = { fromMembers: true, withoutLabels: ["hold"] };

  it("[TC-PDAUTO-438] peek does not see what a find would not take", async () => {
    const h = await issueHarness();
    add(h, 1, 1, { association: "NONE" });
    add(h, 2, 1, { association: "MEMBER", labels: ["Hold"] });
    expect(await find(h, { peek: true, ...both })).toMatchObject({ branch: "none", output: { found: false } });
    add(h, 3, 1, { association: "MEMBER" });
    expect(await find(h, { peek: true, ...both })).toMatchObject({ branch: "found", output: { key: "acme/app#3" }, subject: null });
  });

  it("[TC-PDAUTO-438] recentMinutes: a new issue", async () => {
    const h = await issueHarness();
    h.github.add(1, h.clock.now - 20 * MIN, { association: "NONE" });
    h.github.add(2, h.clock.now - 15 * MIN, { association: "MEMBER", labels: ["Hold"] });
    expect(await find(h, { ...NEW, ...both })).toMatchObject({ status: "succeeded", branch: "none" });
    expect((await find(h, NEW)).output.key).toBe("acme/app#1");
    h.github.add(3, h.clock.now - 10 * MIN, { association: "OWNER" });
    expect((await find(h, { ...NEW, ...both })).output.key).toBe("acme/app#3");
  });

  it("[TC-PDAUTO-438] recentMinutes: one opened again, and one given a label that is asked for", async () => {
    const h = await issueHarness();
    const asking = { ...NEW, ...both, labels: ["ready"] };
    const old = (number: number, extra: Partial<FakeIssue>, event: "reopened" | "labeled"): void => {
      const { key } = h.github.add(number, h.clock.now - DAY, { labels: ["ready"], updated: h.clock.now - 5 * MIN, ...extra });
      h.github.events.push({ event, at: h.clock.now - (10 - number) * MIN, key, ...(event === "labeled" ? { label: "ready" } : {}) });
    };
    old(1, { association: "COLLABORATOR" }, "reopened");
    old(2, { association: "COLLABORATOR" }, "labeled");
    old(3, { association: "MEMBER", labels: ["ready", "HOLD"] }, "reopened");
    old(4, { association: "MEMBER", labels: ["ready", "HOLD"] }, "labeled");
    expect(await find(h, asking)).toMatchObject({ status: "succeeded", branch: "none", output: { found: false, recentMinutes: 30 } });
    old(5, { association: "MEMBER" }, "labeled");
    expect((await find(h, asking)).output.key).toBe("acme/app#5");
  });

  it("[TC-PDAUTO-438] skip passes over what a run holds, and the conditions leave out the rest without being counted as passed over", async () => {
    const h = await issueHarness();
    add(h, 1, 1, { association: "MEMBER" });
    add(h, 2, 1, { association: "NONE" });
    add(h, 3, 1, { association: "MEMBER", labels: ["hold"] });
    add(h, 4, 1, { association: "MEMBER" });
    const queue = (await h.service.create(ORG, OWNER, queueFlow({ skip: { held: "workflow" }, ...both }))).id;
    expect((await h.output(await h.start(queue))).key).toBe("acme/app#1");
    const second = await h.output(await h.start(queue));
    expect(second).toMatchObject({ found: true, key: "acme/app#4", skipped: { total: 1, reasons: { held: 1 } } });
    expect(second.skipped).not.toHaveProperty("filtered");
  });
});

describe("[TC-PDAUTO-439] Jira: the labels go into the query, and members are refused", () => {
  it("[TC-PDAUTO-439] leaves out the issues with one of the labels and keeps those with no label, on Cloud and Data Center", async () => {
    for (const cloud of [true, false]) {
      const h = await issueHarness({ cloud });
      h.jira.add(1, h.clock.now - 4 * MIN, { labels: ["hold", "bug"] });
      const none = h.jira.add(2, h.clock.now - 3 * MIN);
      const other = h.jira.add(3, h.clock.now - 2 * MIN, { labels: ["bug"] });
      const config = { project: "OPS", withoutLabels: ["hold", "done"] };
      const jql = '(labels is EMPTY OR labels not in ("hold", "done"))';
      expect((await find(h, config, { kind: "jira" })).output.key).toBe(none.key);
      expect((await find(h, { ...config, order: "newest" }, { kind: "jira" })).output.key).toBe(other.key);
      expect((await find(h, { ...config, ...NEW }, { kind: "jira" })).output.key).toBe(none.key);
      expect((await find(h, { ...config, skip: { held: "any" } }, { kind: "jira" })).output.key).toBe(none.key);
      const asked = h.jira.sent.filter((sent) => sent.path.includes("/search")).map((sent) => String(sent.body.jql ?? sent.query.get("jql")));
      expect(asked[0]).toBe(`project = "OPS" AND ${jql} AND statusCategory != Done ORDER BY created ASC, key ASC`);
      expect(asked).toHaveLength(4);
      expect(asked.every((query) => query.includes(` AND ${jql} AND `))).toBe(true);
    }
  });

  it("[TC-PDAUTO-439] without it the query is the one it was, and a label with a space is refused as one of labels is", async () => {
    const h = await issueHarness();
    h.jira.add(1, h.clock.now - MIN);
    await find(h, { project: "OPS", labels: ["bug"] }, { kind: "jira" });
    expect(h.jira.sent[0]?.body.jql).toBe('project = "OPS" AND labels = "bug" AND statusCategory != Done ORDER BY created ASC, key ASC');
    expect(await find(h, { withoutLabels: ["on hold"] }, { kind: "jira" })).toMatchObject({ status: "failed", code: "ISSUE_LABEL_INVALID" });
  });

  it("[TC-PDAUTO-439] fromMembers fails the step with the reason before Jira is asked, however the find looks", async () => {
    for (const config of [{}, { peek: true }, NEW, { skip: { held: "workflow" } }]) {
      const h = await issueHarness();
      h.jira.add(1, h.clock.now - MIN);
      const refused = await find(h, { project: "OPS", fromMembers: true, ...config }, { kind: "jira" });
      expect(refused).toMatchObject({ status: "failed", code: "ISSUE_QUERY_UNSUPPORTED", subject: null });
      expect(refused.message).toContain("Jira does not say who belongs to an organization");
      expect(h.jira.sent).toHaveLength(0);
      expect((await find(h, { project: "OPS", fromMembers: false, ...config }, { kind: "jira" })).branch).toBe("found");
    }
  });
});

describe("[TC-PDAUTO-440] none among the first ones is not said as nothing to do", () => {
  const bound = { total: 0, reasons: { held: 0, attempts: 0, cooldown: 0, subject: 0, created: 0 }, keys: [], leftOut: 0, boundReached: true, filtered: 90 };

  it("[TC-PDAUTO-440] a find, a look, a dry run and a queue say the bound was reached, after 90 issues and no more", async () => {
    const h = await issueHarness();
    add(h, 1, 90, { labels: ["hold"] });
    add(h, 91, 1, {});
    for (const [config, options] of [[{}, {}], [{ peek: true }, {}], [{}, { dryRun: true }], [{ skip: { held: "workflow" } }, {}]] as Array<[Json, { dryRun?: boolean }]>) {
      h.github.sent.length = 0;
      expect(await find(h, { withoutLabels: ["hold"], ...config }, options)).toMatchObject({ status: "succeeded", branch: "none", output: { found: false, skipped: bound } });
      expect(h.github.sent.map((sent) => [sent.query.get("per_page"), sent.query.get("page")])).toEqual([["30", "1"], ["30", "2"], ["30", "3"]]);
    }
  });

  it("[TC-PDAUTO-440] counts what skip passed over apart from what the conditions left out", async () => {
    const h = await issueHarness();
    add(h, 1, 89, { association: "NONE" });
    add(h, 90, 2, { association: "MEMBER" });
    const queue = (await h.service.create(ORG, OWNER, queueFlow({ skip: { held: "workflow" }, fromMembers: true }))).id;
    expect((await h.output(await h.start(queue))).key).toBe("acme/app#90");
    expect(await h.output(await h.start(queue))).toEqual({ found: false, skipped: { ...bound, total: 1, reasons: { ...bound.reasons, held: 1 }, keys: [{ key: "acme/app#90", reason: "held" }], filtered: 89 } });
  });

  it("[TC-PDAUTO-440] a list read to its end is nothing to do, and says nothing more", async () => {
    const h = await issueHarness();
    add(h, 1, 89, { labels: ["hold"] });
    for (const config of [{}, { peek: true }, { skip: { held: "workflow" } }]) expect((await find(h, { withoutLabels: ["hold"], ...config })).output).toEqual({ found: false });
  });
});
