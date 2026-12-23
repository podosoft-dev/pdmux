import { afterAll, afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { FakeComments } from "../issue-trackers/comments.fixture";
import { closeHarnesses, definition, dropSchema, issueHarness, MIN, ORG, OWNER, queueFlow, type IssueHarness, type Json } from "./issue-flow.fixture";
import { roundFrom } from "./issue-projects";
import { REFUSED, Repositories } from "./issue-projects.fixture";
import { WorkflowVersion } from "./workflow.entity";

/** `issue.find` over a list of repositories (`projects`). */

setDefaultTimeout(20_000);
afterEach(closeHarnesses);
afterAll(dropSchema);

const A = "acme/a", B = "acme/b", C = "acme/c", D = "acme/d";
const row = (project: string, extra: Json = {}): Json => ({ project, base: "main", ...extra });
const list = (...names: string[]): Json => ({ projects: names.map((name) => row(name)) });
const flow = (config: Json, node: Json = {}, extra: Json = {}): Json => definition([{ id: "find", type: "issue.find", config: { connection: "github", ...config }, ...node }], [["start", "find"]], extra);

async function bench(): Promise<{ h: IssueHarness; repos: Repositories }> {
  const h = await issueHarness();
  return { h, repos: new Repositories(h) };
}

const save = async (h: IssueHarness, document: Json): Promise<string> => (await h.service.create(ORG, OWNER, document)).id;

interface Found { status?: string; branch: string | null; code: string | null; output: Json; subject: string | null }
async function go(h: IssueHarness, workflow: string, options: { subject?: string; dryRun?: boolean } = {}): Promise<Found> {
  // Two runs of one moment have no order.
  h.clock.now += 1_000;
  const run = await h.start(workflow, options);
  const step = await h.step(run, "find");
  return { status: step?.status, branch: step?.branch ?? null, code: step?.code ?? null, output: (step?.output ?? {}) as Json, subject: (await h.run(run)).subjectKey };
}

describe("[TC-PDAUTO-742] a step that names one project does what it did", () => {
  it("[TC-PDAUTO-742] GitHub: the same request and the same output, found and not", async () => {
    const h = await issueHarness();
    const created = h.clock.now - MIN;
    h.github.add(1, created, { labels: ["bug"] });
    const workflow = await save(h, flow({ project: "acme/app", labels: ["bug"], author: "octo" }));
    const sent = "state=open&labels=bug&creator=octo&sort=created&direction=asc&per_page=30&page=1";
    expect((await go(h, workflow)).output).toEqual({
      found: true, kind: "github", key: "acme/app#1", number: 1, title: "Issue 1", body: "", bodyTruncated: false, url: "https://github.com/acme/app/issues/1",
      labels: ["bug"], state: "open", author: "octo", createdAt: new Date(created).toISOString(), updatedAt: new Date(created).toISOString(),
    });
    h.github.issues[0]!.closed = true;
    expect((await go(h, workflow)).output).toEqual({ found: false });
    expect(h.github.sent.map(({ method, path, query }) => `${method} ${path}?${query}`)).toEqual(Array(2).fill(`GET /repos/acme/app/issues?${sent}`));
  });

  it("[TC-PDAUTO-742] Jira: the same query, and none is needed", async () => {
    const h = await issueHarness();
    h.jira.add(1, h.clock.now - MIN);
    for (const project of [{ project: "OPS" }, {}]) {
      const found = await go(h, await save(h, flow({ connection: "jira", ...project })));
      expect(found.output.key).toBe("OPS-1");
      for (const added of ["repository", "projectErrors", "projectsNotLooked", "lastProject"]) expect(found.output).not.toHaveProperty(added);
    }
    expect(h.jira.sent.map(({ body }) => body.jql)).toEqual(['project = "OPS" AND statusCategory != Done ORDER BY created ASC, key ASC', "statusCategory != Done ORDER BY created ASC, key ASC"]);
  });

  it("[TC-PDAUTO-742] a refusal is the step's as it was, and a limited call is still waited for", async () => {
    const { h, repos } = await bench();
    const workflow = await save(h, flow({ project: A }));
    expect(await go(h, workflow)).toMatchObject({ status: "failed", code: "ISSUE_NOT_FOUND", output: { connection: "github", tracker: "github", operation: "find", code: "ISSUE_NOT_FOUND", status: 404 } });
    repos.add(A, 1);
    let limited = 1;
    repos.instead.set(A, () => (limited-- > 0 ? { ...REFUSED.hurried(), headers: { "retry-after": "0" } } : null));
    repos.asked();
    expect((await go(h, workflow)).output.key).toBe(`${A}#1`);
    expect(repos.asked()).toEqual([A, A]);
  });
});

describe("[TC-PDAUTO-743] each run looks on from where the last one stopped", () => {
  it("[TC-PDAUTO-743] after a repository with an issue comes the next one, round the list", async () => {
    const { h, repos } = await bench();
    for (const name of [A, B, C]) repos.add(name, 1);
    const workflow = await save(h, flow(list(A, B, C)));
    const keys: unknown[] = [];
    for (let n = 0; n < 4; n++) keys.push((await go(h, workflow)).output.key);
    expect(keys).toEqual([`${A}#1`, `${B}#1`, `${C}#1`, `${A}#1`]);
    expect(repos.asked()).toEqual([A, B, C, A]);
  });

  it("[TC-PDAUTO-743] empty ones are passed by, and a run that found nothing leaves the round where it began", async () => {
    const { h, repos } = await bench();
    for (const name of [A, B, C]) repos.of(name);
    const issue = repos.add(B, 1);
    const workflow = await save(h, flow(list(A, B, C)));
    expect((await go(h, workflow)).output).toMatchObject({ key: `${B}#1`, lastProject: B });
    issue.closed = true;
    repos.asked();
    expect(await go(h, workflow)).toMatchObject({ branch: "none", output: { found: false, lastProject: B } });
    expect(repos.asked()).toEqual([C, A, B]);
  });

  it("[TC-PDAUTO-743] a dry run looks from there too and moves nothing on, nor does another workflow", async () => {
    const { h, repos } = await bench();
    for (const name of [A, B, C]) repos.add(name, 1);
    const workflow = await save(h, flow(list(A, B, C)));
    await go(h, workflow);
    for (let n = 0; n < 2; n++) expect((await go(h, workflow, { dryRun: true })).output.key).toBe(`${B}#1`);
    expect((await go(h, await save(h, flow(list(A, B, C))))).output.key).toBe(`${A}#1`);
    expect((await go(h, workflow)).output.key).toBe(`${B}#1`);
  });

  it("[TC-PDAUTO-743] a dry run holds no issue: a real run takes the same one", async () => {
    const { h, repos } = await bench();
    repos.add(A, 1);
    const workflow = await save(h, queueFlow({ project: undefined, ...list(A), skip: { held: "any", maxAttempts: 1 } }));
    expect((await go(h, workflow, { dryRun: true })).output.key).toBe(`${A}#1`);
    expect(await go(h, workflow)).toMatchObject({ output: { key: `${A}#1` }, subject: `${A}#1` });
  });

  it("[TC-PDAUTO-743] goes on after a row that was switched off, and from the top when it is gone", () => {
    const rows = [A, B, C].map((project) => ({ project }));
    const names = (last: string | null): string[] => roundFrom(rows, last).map(({ project }) => project);
    expect([names(null), names("ACME/A"), names(C), names(D)]).toEqual([[A, B, C], [B, C, A], [A, B, C], [A, B, C]]);
  });

  it("[TC-PDAUTO-743] a count adds all of them up, and a look takes nothing", async () => {
    const { h, repos } = await bench();
    repos.add(A, 1);
    repos.add(A, 2);
    repos.add(B, 1);
    const look = await go(h, await save(h, flow({ ...list(A, B), peek: true })));
    expect(look).toMatchObject({ output: { key: `${A}#1`, repository: { project: A } }, subject: null });
    expect((await go(h, await save(h, flow({ ...list(A, B), peek: true, count: true })))).output).toMatchObject({ found: true, count: 3, countMore: false });
    expect((await go(h, await save(h, flow({ ...list(A, B, C), peek: true, count: true })))).output).toMatchObject({ count: 3, countMore: true, projectErrors: [{ project: C }] });
  });
});

describe("[TC-PDAUTO-744] the output says how to work in the repository", () => {
  it("[TC-PDAUTO-744] base, check and land of the one chosen, which a later step reads", async () => {
    const { h, repos } = await bench();
    repos.of(A);
    repos.add(B, 7);
    const projects = [row(A, { check: "make a" }), row(B, { base: "release/1.x", check: "make test" })];
    const document = definition([
      { id: "find", type: "issue.find", config: { connection: "github", projects } },
      { id: "same", type: "condition", config: { left: "{{ nodes.find.output.repository.project }} {{ nodes.find.output.repository.base }} {{ nodes.find.output.repository.check }} {{ nodes.find.output.repository.land }}", op: "eq", right: `${B} release/1.x make test base` } },
    ], [["start", "find"], ["find", "same", "found"]]);
    const run = await h.start(await save(h, document));
    expect((await h.output(run)).repository).toEqual({ project: B, base: "release/1.x", check: "make test", land: "base" });
    expect((await h.step(run, "same"))?.branch).toBe("true");
  });

  it("[TC-PDAUTO-754] a row without land: base with a check, pr without one", async () => {
    const { h, repos } = await bench();
    repos.add(A, 1);
    repos.add(B, 1);
    const workflow = await save(h, flow({ projects: [row(A, { check: "make test" }), row(B, { check: "  " })] }));
    expect((await go(h, workflow)).output.repository).toEqual({ project: A, base: "main", check: "make test", land: "base" });
    expect((await go(h, workflow)).output.repository).toEqual({ project: B, base: "main", check: "", land: "pr" });
  });
});

describe("[TC-PDAUTO-745] a repository that is switched off is not asked", () => {
  it("[TC-PDAUTO-745] passes it by, and ends with none without a request when all are off", async () => {
    const { h, repos } = await bench();
    for (const name of [A, B, C]) repos.add(name, 1);
    const workflow = await save(h, flow({ projects: [row(A), row(B, { enabled: false }), row(C)] }));
    for (const key of [`${A}#1`, `${C}#1`, `${A}#1`]) expect((await go(h, workflow)).output.key).toBe(key);
    expect(repos.asked()).toEqual([A, C, A]);
    const off = { projects: [row(A, { enabled: false }), row(B, { enabled: false })] };
    expect(await go(h, await save(h, flow({ ...off, lastCommentBy: "others" })))).toMatchObject({ status: "succeeded", branch: "none", output: { found: false } });
    expect((await go(h, await save(h, flow({ ...off, peek: true, count: true })))).output).toEqual({ found: false, count: 0, claimedCount: 0, countMore: false });
    expect(repos.asked()).toEqual([]);
  });
});

describe("[TC-PDAUTO-747] a run started about an issue looks only where that issue is", () => {
  const skip = { held: "any", maxAttempts: 1 };

  it("[TC-PDAUTO-747] uses that repository's settings, and does not move the round on", async () => {
    const { h, repos } = await bench();
    for (const name of [A, B, C]) repos.add(name, 1);
    repos.add(A, 2);
    const workflow = await save(h, flow({ projects: [row(A), row(B), row(C, { base: "dev" })], skip }));
    await go(h, workflow);
    repos.asked();
    expect((await go(h, workflow, { subject: `${C}#1` })).output).toMatchObject({ key: `${C}#1`, repository: { project: C, base: "dev" } });
    expect(repos.asked()).toEqual([C]);
    expect((await go(h, workflow)).output.key).toBe(`${B}#1`);
  });

  it("[TC-PDAUTO-747] refuses one that is not in the list or is switched off, and asks nothing", async () => {
    const { h, repos } = await bench();
    const workflow = await save(h, flow({ projects: [row(A), row(B, { enabled: false })], skip }));
    expect(await go(h, workflow, { subject: `${D}#1` })).toMatchObject({ status: "failed", code: "ISSUE_PROJECT_NOT_LISTED" });
    expect(await go(h, workflow, { subject: `${B}#1` })).toMatchObject({ status: "failed", code: "ISSUE_PROJECT_OFF" });
    expect(repos.asked()).toEqual([]);
  });
});

describe("[TC-PDAUTO-748] a repository that cannot be read does not stop the others", () => {
  it("[TC-PDAUTO-748] 404, 403, a moved one and 5xx are noted and the next is looked at", async () => {
    const { h, repos } = await bench();
    repos.instead.set(B, REFUSED.hidden);
    repos.instead.set(C, REFUSED.broken);
    repos.instead.set("acme/m", REFUSED.moved);
    const issue = repos.add(D, 1);
    const workflow = await save(h, flow(list(A, B, "acme/m", C, D)));
    const projectErrors = [
      { project: A, code: "ISSUE_NOT_FOUND", status: 404 }, { project: B, code: "ISSUE_TRACKER_DENIED", status: 403 },
      { project: "acme/m", code: "HTTP_REDIRECT_NOT_FOLLOWED", status: 301 }, { project: C, code: "ISSUE_TRACKER_UNAVAILABLE", status: 502 },
    ];
    expect(await go(h, workflow)).toMatchObject({ status: "succeeded", branch: "found", output: { key: `${D}#1`, projectErrors } });
    issue.closed = true;
    const none = await go(h, workflow);
    expect(none).toMatchObject({ status: "succeeded", branch: "none", output: { projectErrors } });
    expect(none.output).not.toHaveProperty("projectsNotLooked");
  });

  it("[TC-PDAUTO-748] stops while there is still time to say what it saw, and says how many were left", async () => {
    const { h, repos } = await bench();
    for (const name of [A, B, C, D]) repos.of(name);
    for (const name of [A, B]) repos.instead.set(name, () => {
      h.clock.now += 20_000;
      return null;
    });
    // 1 s for a call: the step has 95 s in all, and the walk stops asking 6 s before that.
    repos.instead.set(C, () => {
      h.clock.now += 50_000;
      return null;
    });
    const workflow = await save(h, flow(list(A, B, C, D), { timeoutMs: 1_000 }));
    expect(await go(h, workflow)).toMatchObject({ status: "succeeded", branch: "none", output: { projectsNotLooked: 1, lastProject: C } });
    expect(repos.asked()).toEqual([A, B, C]);
    // The one that was left is the first of the next run.
    await go(h, workflow);
    expect(repos.asked()[0]).toBe(D);
  });

  it("[TC-PDAUTO-748] what was passed over in each is counted together", async () => {
    const { h, repos } = await bench();
    for (const name of [A, B, C]) repos.add(name, 1);
    const workflow = await save(h, flow({ ...list(A, B, C), skip: { held: "any", maxAttempts: 1 } }));
    for (let n = 0; n < 3; n++) expect((await go(h, workflow)).output.found).toBe(true);
    const { output } = await go(h, workflow);
    expect(output).toMatchObject({ found: false, skipped: { total: 3, reasons: { attempts: 3, held: 0 } } });
    expect(((output.skipped as Json).keys as Json[]).map(({ key }) => key)).toEqual([`${A}#1`, `${B}#1`, `${C}#1`]);
  });
});

describe("[TC-PDAUTO-749] refused credentials are the connection's problem", () => {
  it("[TC-PDAUTO-749] 401 fails the step at once, with no other repository asked", async () => {
    const { h, repos } = await bench();
    repos.of(A);
    repos.instead.set(B, REFUSED.credentials);
    repos.add(C, 1);
    expect(await go(h, await save(h, flow(list(A, B, C))))).toMatchObject({ status: "failed", code: "ISSUE_TRACKER_DENIED", output: { status: 401 } });
    expect(repos.asked()).toEqual([A, B]);
  });
});

describe("[TC-PDAUTO-750] a rate limit is not waited for", () => {
  it("[TC-PDAUTO-750] the next repository is tried once, and may have an issue", async () => {
    const { h, repos } = await bench();
    repos.instead.set(A, REFUSED.hurried);
    repos.add(B, 1);
    const started = performance.now();
    expect((await go(h, await save(h, flow(list(A, B))))).output).toMatchObject({ key: `${B}#1`, projectErrors: [{ project: A, code: "ISSUE_TRACKER_RATE_LIMITED", status: 429 }] });
    // The tracker asked for 30 s.
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(repos.asked()).toEqual([A, B]);
  });

  it("[TC-PDAUTO-750] a second limit ends it, and the rest are said not to have been looked at", async () => {
    const { h, repos } = await bench();
    repos.of(A);
    repos.instead.set(B, () => REFUSED.spent(h.clock.now));
    repos.instead.set(C, () => REFUSED.spent(h.clock.now));
    for (const name of [D, "acme/e"]) repos.add(name, 1);
    const limited = (project: string): Json => ({ project, code: "ISSUE_TRACKER_RATE_LIMITED", status: 403 });
    expect(await go(h, await save(h, flow(list(A, B, C, D, "acme/e"))))).toMatchObject({
      status: "succeeded", branch: "none", output: { found: false, projectErrors: [limited(B), limited(C)], projectsNotLooked: 2, lastProject: C },
    });
    expect(repos.asked()).toEqual([A, B, C]);
  });
});

describe("[TC-PDAUTO-751] none is not said when nothing could be read", () => {
  it("[TC-PDAUTO-751] fails with each repository's reason, and is not tried again when every answer is final", async () => {
    const { h, repos } = await bench();
    repos.instead.set(B, REFUSED.hidden);
    const workflow = await save(h, flow({ projects: [row(A), row(B), row(C, { enabled: false })] }, { retry: { attempts: 2, delayMs: 1_000 } }));
    const failed = await go(h, workflow);
    expect(failed).toMatchObject({ status: "failed", code: "ISSUE_PROJECTS_FAILED", output: { projectErrors: [{ project: A, status: 404 }, { project: B, status: 403 }], lastProject: B } });
    expect(failed.output).not.toHaveProperty("projectsNotLooked");
    h.clock.now += MIN;
    await h.settle();
    expect(repos.asked()).toEqual([A, B]);
  });

  it("[TC-PDAUTO-751] follows the retry setting when one of them may answer later", async () => {
    const { h, repos } = await bench();
    repos.instead.set(B, REFUSED.broken);
    const workflow = await save(h, flow(list(A, B), { retry: { attempts: 2, delayMs: 1_000 } }));
    const run = await h.start(workflow);
    repos.instead.delete(B);
    repos.add(B, 1);
    h.clock.now += MIN;
    await h.settle();
    expect((await h.output(run)).key).toBe(`${B}#1`);
  });
});

describe("[TC-PDAUTO-752] nothing new is only said of repositories that were read", () => {
  it("[TC-PDAUTO-752] recentMinutes fails when one could not be read, and still finds what is new elsewhere", async () => {
    const { h, repos } = await bench();
    repos.of(B);
    const recent = { peek: true, recentMinutes: 30 };
    const workflow = await save(h, flow({ ...list(A, B), ...recent }));
    expect(await go(h, workflow)).toMatchObject({ status: "failed", code: "ISSUE_RECENT_UNKNOWN", output: { projectErrors: [{ project: A, status: 404 }] } });
    repos.of(A);
    expect(await go(h, workflow)).toMatchObject({ status: "succeeded", branch: "none", output: { recentMinutes: 30 } });
    repos.instead.set(A, REFUSED.gone);
    repos.of(B).add(1, h.clock.now - MIN);
    expect((await go(h, workflow)).output).toMatchObject({ found: true, key: `${B}#1` });
  });
});

describe("[TC-PDAUTO-776] one issue is one run's, whichever repository it is in", () => {
  it("[TC-PDAUTO-776] two runs that look at the same moment take different issues", async () => {
    const { h, repos } = await bench();
    repos.add(A, 1);
    repos.add(B, 1);
    const workflow = await save(h, queueFlow({ project: undefined, ...list(A, B), skip: { held: "any", maxAttempts: 3 } }));
    // Each has read what is held, and asked, before any of them is answered.
    let asking = 0;
    let all = (): void => undefined;
    const together = new Promise<void>((resolve) => (all = resolve));
    h.github.onItsWay = async () => {
      if (++asking === 3) all();
      await together;
    };
    const runs = await Promise.all([1, 2, 3].map(async () => (await h.service.runManual(ORG, workflow, OWNER, {}, { allowDisabled: true })).id));
    await h.settle();
    const subjects = await Promise.all(runs.map(async (id) => (await h.run(id)).subjectKey));
    expect([...subjects].sort()).toEqual([`${A}#1`, `${B}#1`, null].sort());
    for (const id of runs) {
      const output = await h.output(id);
      const { subjectKey } = await h.run(id);
      expect(output.key ?? null).toBe(subjectKey);
    }
  });

  it("[TC-PDAUTO-776] an error after the issue was taken is the step's: no other repository is looked at, and a retry stays with it", async () => {
    const { h, repos } = await bench();
    const said = new FakeComments();
    const issue = repos.add(A, 1);
    repos.of(B);
    const github = h.github.answer.bind(h.github);
    h.github.answer = (sent) => said.github(sent.method, sent.path, sent.query) ?? github(sent);
    const stages = [{ id: "waiting", github: { state: "open" } }, { id: "review", github: { state: "closed" } }];
    const config = { ...list(A, B), stage: ["waiting"], reopen: { stages: ["review"], quietMinutes: 1 }, skip: { held: "any", maxAttempts: 5 } };
    const workflow = await save(h, flow(config, { retry: { attempts: 2, delayMs: 1_000 } }, { issues: { stages } }));
    expect((await go(h, workflow)).subject).toBe(`${A}#1`);

    // A person answers, so the next run takes the issue again and then reads its stage once more. That read fails.
    issue.closed = true;
    said.say(issue.key.replace("acme/app", A), { id: "reader" }, h.clock.now + MIN);
    h.clock.now += 5 * MIN;
    repos.add(B, 1);
    let read = 0;
    repos.instead.set(A, ({ path }) => (path.endsWith("/issues/1") && ++read === 3 ? REFUSED.broken() : null));
    repos.asked();
    const run = await h.start(workflow);
    expect(read).toBe(3);
    expect((await h.run(run)).subjectKey).toBe(`${A}#1`);
    expect((await h.step(run, "find"))?.output?.key).not.toBe(`${B}#1`);
    // Replies are looked for in every repository first, B's before A's: it is the one after the last.
    expect(repos.asked().filter((name) => name !== "/user").lastIndexOf(B)).toBe(0);

    h.clock.now += MIN;
    await h.settle();
    expect(repos.asked()).not.toContain(B);
    expect((await h.run(run)).subjectKey).toBe(`${A}#1`);
    const { key } = await h.output(run);
    expect([undefined, `${A}#1`]).toContain(key as string | undefined);
  });

  it("[TC-PDAUTO-776] replies in every repository come before new work in any", async () => {
    const { h, repos } = await bench();
    const said = new FakeComments();
    const github = h.github.answer.bind(h.github);
    h.github.answer = (sent) => said.github(sent.method, sent.path, sent.query) ?? github(sent);
    const answered = repos.add(B, 1);
    repos.of(A);
    repos.of(C);
    const stages = [{ id: "waiting", github: { state: "open" } }, { id: "review", github: { state: "closed" } }];
    const workflow = await save(h, flow({ ...list(A, B, C), stage: ["waiting"], reopen: { stages: ["review"], quietMinutes: 1 }, skip: { held: "any", maxAttempts: 5 } }, {}, { issues: { stages } }));
    expect((await go(h, workflow)).output.key).toBe(`${B}#1`);
    answered.closed = true;
    said.say(`${B}#1`, { id: "reader" }, h.clock.now + MIN);
    h.clock.now += 5 * MIN;
    repos.add(C, 1);
    expect((await go(h, workflow)).output).toMatchObject({ key: `${B}#1`, reopened: true, repository: { project: B } });
    expect((await go(h, workflow)).output.key).toBe(`${C}#1`);
  });
});

describe("[TC-PDAUTO-777] the conditions on an issue hold in every repository", () => {
  it("[TC-PDAUTO-777] labels to leave out and members only, for a find and for a count", async () => {
    const { h, repos } = await bench();
    const only = { withoutLabels: ["hold"], fromMembers: true };
    repos.add(A, 1, { association: "MEMBER", labels: ["Hold"] });
    repos.add(A, 2, { association: "NONE" });
    repos.add(B, 1, { association: "CONTRIBUTOR" });
    repos.add(B, 2, { association: "OWNER", labels: ["hold", "bug"] });
    repos.add(C, 1, { association: "COLLABORATOR" });
    repos.add(C, 2, { association: "MEMBER", labels: ["bug"] });
    expect((await go(h, await save(h, flow({ ...list(A, B, C), ...only })))).output).toMatchObject({ key: `${C}#2`, repository: { project: C } });
    expect(await go(h, await save(h, flow({ ...list(A, B), ...only })))).toMatchObject({ branch: "none" });
    expect((await go(h, await save(h, flow({ ...list(A, B, C), ...only, peek: true, count: true })))).output.count).toBe(1);
  });
});

describe("[TC-PDAUTO-780] a workflow saved before runs and is saved as it was", () => {
  it("[TC-PDAUTO-780] its stored version is read unchanged, and saving it again adds nothing", async () => {
    const h = await issueHarness();
    h.github.add(1, h.clock.now - MIN);
    const id = await save(h, flow({ project: "acme/app" }));
    const versions = h.db.getRepository(WorkflowVersion);
    const [before] = await versions.find({ where: { workflowId: id } });
    expect((await go(h, id)).output.key).toBe("acme/app#1");
    const opened = await h.service.get(ORG, id);
    await h.service.update(ORG, id, OWNER, { ...(opened.definition as unknown as Json), description: "Opened and saved" });
    const after = await versions.findOneOrFail({ where: { workflowId: id, version: 2 } });
    const config = (version: WorkflowVersion): unknown => (JSON.parse(version.definition) as { nodes: Json[] }).nodes.find((node) => node.id === "find")?.config;
    expect(config(before!)).toEqual({ connection: "github", project: "acme/app" });
    expect(config(after)).toEqual(config(before!));
  });
});
