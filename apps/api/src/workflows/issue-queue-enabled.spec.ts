import { afterAll, afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { closeHarnesses, dropSchema, FakeJira, issueHarness, MIN, ORG, OWNER, queueFlow, type IssueHarness, type Json } from "./issue-flow.fixture";
import { enabledAtAfter, switchedOnAt } from "./workflow-enabled";

/** `skip.createdBefore: "enabled"`: a workflow starts with the issues made since it was last switched on. */

setDefaultTimeout(20_000);
afterEach(closeHarnesses);
afterAll(dropSchema);

const DAY = 86_400_000;
const SINCE = { createdBefore: "enabled" };

const save = async (h: IssueHarness, find: Json, options: { enabled?: boolean; kind?: "github" | "jira" } = {}): Promise<string> =>
  (await h.service.create(ORG, OWNER, queueFlow(find, options.kind ? { kind: options.kind } : {}), options.enabled === undefined ? {} : { enabled: options.enabled })).id;
const found = async (h: IssueHarness, id: string, options: { subject?: string; dryRun?: boolean } = {}): Promise<Json> => h.output(await h.start(id, options));
const enabledAt = async (h: IssueHarness, id: string): Promise<string | null> => (await h.service.get(ORG, id)).enabledAt;

describe("[TC-PDFLOW-877] only the issues made since the workflow was switched on", () => {
  it("[TC-PDFLOW-877] [TC-PDFLOW-878] [TC-PDFLOW-887] passes the older ones over as `created`, and takes the first later one", async () => {
    const h = await issueHarness();
    const old = h.github.add(1, h.clock.now - DAY);
    h.github.add(2, h.clock.now - 2 * DAY);
    const id = await save(h, { skip: SINCE });
    const on = new Date(h.clock.now).toISOString();
    h.clock.now += 5 * MIN;
    // Somebody writes on the old one, so GitHub lists it again: it is still from before.
    old.updated = h.clock.now;
    h.clock.now += MIN;
    expect(await found(h, id)).toEqual({ found: false, enabledAt: on, skipped: { total: 1, reasons: { held: 0, attempts: 0, cooldown: 0, subject: 0, created: 1 }, keys: [{ key: "acme/app#1", reason: "created" }], leftOut: 0 } });
    h.github.add(3, h.clock.now);
    h.clock.now += MIN;
    const taken = await found(h, id);
    expect(taken).toMatchObject({ found: true, key: "acme/app#3" });
    expect(taken).not.toHaveProperty("enabledAt");
  });

  it("[TC-PDFLOW-878] an issue made in the second of the switch itself is after it: a tracker writes whole seconds", async () => {
    const h = await issueHarness();
    h.clock.now += 700;
    const id = await save(h, { skip: SINCE });
    h.github.add(1, h.clock.now - 700);
    h.github.add(2, h.clock.now - 1_700);
    h.clock.now += MIN;
    expect((await found(h, id)).key).toBe("acme/app#1");
  });

  it("[TC-PDFLOW-879] switching off and on starts again: what was made in between is passed over", async () => {
    const h = await issueHarness();
    const id = await save(h, { skip: SINCE });
    h.clock.now += MIN;
    await h.service.setEnabled(ORG, id, OWNER, false);
    h.clock.now += MIN;
    h.github.add(1, h.clock.now);
    h.clock.now += MIN;
    // [TC-PDFLOW-885] Off, and started by hand: the last time it was on is what counts.
    expect(await found(h, id, { dryRun: true })).toMatchObject({ found: true, key: "acme/app#1" });
    await h.service.setEnabled(ORG, id, OWNER, true);
    h.clock.now += MIN;
    expect((await found(h, id)).found).toBe(false);
  });

  it("[TC-PDFLOW-885] a workflow that is off goes by the last time it was on", async () => {
    const h = await issueHarness();
    h.github.add(1, h.clock.now - MIN);
    const id = await save(h, { skip: SINCE });
    const on = await enabledAt(h, id);
    h.clock.now += MIN;
    h.github.add(2, h.clock.now);
    h.clock.now += MIN;
    await h.service.setEnabled(ORG, id, OWNER, false);
    expect(await enabledAt(h, id)).toBe(on);
    // Later than the switch, as a person is: a run of the same instant counts as one that waited (`workflow-pause.ts`).
    h.clock.now += 1_000;
    expect((await found(h, id)).key).toBe("acme/app#2");
  });

  it("[TC-PDFLOW-884] a run started about an older issue takes it, also in a workflow that never was on", async () => {
    const h = await issueHarness();
    h.github.add(1, h.clock.now - DAY);
    h.github.add(2, h.clock.now - 2 * DAY);
    for (const enabled of [true, false]) {
      const id = await save(h, { skip: { held: "workflow", ...SINCE } }, { enabled });
      h.clock.now += MIN;
      expect(await found(h, id, { subject: "acme/app#1" })).toMatchObject({ found: true, key: "acme/app#1", skipped: { reasons: { created: 1 }, keys: [{ key: "acme/app#2", reason: "created" }] } });
    }
  });

  it("[TC-PDFLOW-883] a workflow never switched on finds nothing, asks no tracker and says why", async () => {
    const h = await issueHarness();
    h.github.add(1, h.clock.now - MIN);
    const id = await save(h, { skip: SINCE }, { enabled: false });
    h.clock.now += MIN;
    h.github.add(2, h.clock.now);
    expect(await found(h, id)).toEqual({ found: false, enabledAt: null });
    expect(h.github.sent).toEqual([]);
  });

  it("[TC-PDFLOW-892] a dry run passes the same issues over", async () => {
    const h = await issueHarness();
    h.github.add(1, h.clock.now - DAY, { updated: h.clock.now + MIN });
    const id = await save(h, { skip: SINCE });
    h.clock.now += 2 * MIN;
    expect(await found(h, id, { dryRun: true })).toMatchObject({ found: false, skipped: { reasons: { created: 1 } } });
  });
});

describe("[TC-PDFLOW-880] the time is the switch's, not a save's", () => {
  it("[TC-PDFLOW-880] [TC-PDFLOW-881] saving a definition and switching on again keep it", async () => {
    const h = await issueHarness();
    const id = await save(h, { skip: SINCE });
    const on = await enabledAt(h, id);
    expect(on).toBe(new Date(h.clock.now).toISOString());
    h.clock.now += MIN;
    await h.service.update(ORG, id, OWNER, queueFlow({ skip: { ...SINCE, held: "any" } }));
    expect(await enabledAt(h, id)).toBe(on);
    h.clock.now += MIN;
    await h.service.setEnabled(ORG, id, OWNER, true);
    expect(await enabledAt(h, id)).toBe(on);
    h.clock.now += MIN;
    await h.service.setEnabled(ORG, id, OWNER, false);
    h.clock.now += MIN;
    await h.service.setEnabled(ORG, id, OWNER, true);
    expect(await enabledAt(h, id)).toBe(new Date(h.clock.now).toISOString());
  });

  it("[TC-PDFLOW-882] a workflow made or imported switched on has the time it was made, one made off has none", async () => {
    const h = await issueHarness();
    expect(await enabledAt(h, await save(h, { skip: SINCE }))).toBe(new Date(h.clock.now).toISOString());
    expect(await enabledAt(h, await save(h, { skip: SINCE }, { enabled: false }))).toBeNull();
  });

  it("[TC-PDFLOW-886] one that paused itself and is switched on again goes on from where it was", () => {
    const on = new Date(1_000);
    const before = { enabled: false, enabledAt: on, updatedAt: new Date(5_000) };
    expect(enabledAtAfter({ ...before, pausedItself: true }, true, 9_000)).toEqual(on);
    expect(enabledAtAfter(before, true, 9_000)).toEqual(new Date(9_000));
    expect(enabledAtAfter({ ...before, enabledAt: null, pausedItself: true }, true, 9_000)).toEqual(new Date(9_000));
    // On without a time: an older server switched it on while this one started.
    expect(switchedOnAt({ enabled: true, enabledAt: null, updatedAt: new Date(5_000) })).toEqual(new Date(5_000));
    expect(switchedOnAt({ enabled: false, enabledAt: null, updatedAt: new Date(5_000) })).toBeNull();
  });

  it("[TC-PDFLOW-894] the workflow's view says it, and its exported definition does not", async () => {
    const h = await issueHarness();
    const id = await save(h, { skip: SINCE });
    expect((await h.service.list(ORG)).map((workflow) => workflow.enabledAt)).toEqual([new Date(h.clock.now).toISOString()]);
    expect(JSON.stringify(await h.service.definition(ORG, id))).not.toContain("enabledAt");
  });
});

describe("[TC-PDFLOW-888] GitHub: old open issues do not hide the new ones", () => {
  it("[TC-PDFLOW-888] finds the one made since behind 120 older ones, all written on today, and reads one page", async () => {
    const h = await issueHarness();
    for (let n = 1; n <= 120; n++) h.github.add(n, h.clock.now - DAY - n * MIN, { updated: h.clock.now + 2 * MIN });
    const id = await save(h, { skip: SINCE });
    h.clock.now += MIN;
    h.github.add(500, h.clock.now);
    h.clock.now += 5 * MIN;
    expect(await found(h, id)).toMatchObject({ found: true, key: "acme/app#500" });
    expect(h.github.sent.map((sent) => [sent.query.get("sort"), sent.query.get("direction"), sent.query.get("since"), sent.query.get("page")])).toEqual([["created", "desc", "2026-12-09T00:00:00.000Z", "1"]]);
  });

  it("[TC-PDFLOW-889] takes the oldest of them by default and the newest when asked, over more than a page", async () => {
    const h = await issueHarness();
    h.github.add(1, h.clock.now - DAY);
    const oldest = await save(h, { skip: SINCE });
    const newest = await save(h, { skip: SINCE, order: "newest" });
    for (let n = 1; n <= 40; n++) h.github.add(100 + n, h.clock.now + n * MIN);
    h.clock.now += 60 * MIN;
    expect((await found(h, oldest)).key).toBe("acme/app#101");
    expect((await found(h, newest)).key).toBe("acme/app#140");
  });

  it("[TC-PDFLOW-888] says it stopped at its bound when every issue it read was passed over and there are more", async () => {
    const h = await issueHarness();
    const id = await save(h, { skip: { ...SINCE, maxAttempts: 1 } });
    h.github.add(1, h.clock.now + MIN);
    h.clock.now += 5 * MIN;
    const run = await h.start(id);
    await h.answer(run, "fail");
    const wire = h.github.wire.bind(h.github);
    const keep = h.github.issues[0]!;
    h.github.answer = () => ({ status: 200, json: Array.from({ length: 30 }, () => wire(keep)) });
    expect(await found(h, id)).toMatchObject({ found: false, skipped: { total: 90, reasons: { attempts: 90 }, boundReached: true } });
  });
});

describe("[TC-PDFLOW-890] Jira: a relative time in the query, and the issue's own time decides", () => {
  for (const cloud of [true, false]) {
    it(`[TC-PDFLOW-890] ${cloud ? "Cloud" : "Data Center"}: the old issue inside the edge minute is passed over after the answer`, async () => {
      const h = await issueHarness({ cloud });
      h.clock.now += 40_000;
      h.jira.add(1, h.clock.now - 20_000);
      h.jira.add(2, h.clock.now - DAY);
      const id = await save(h, { skip: SINCE, jql: "labels = pdmux OR priority = High" }, { kind: "jira" });
      h.clock.now += 10 * MIN;
      expect(await found(h, id)).toMatchObject({ found: false, skipped: { total: 1, reasons: { created: 1 }, keys: [{ key: "OPS-1", reason: "created" }] } });
      const jql = String(h.jira.sent[0]?.body.jql ?? h.jira.sent[0]?.query.get("jql"));
      expect(jql).toBe('statusCategory != Done AND (labels = pdmux OR priority = High) AND created >= "-11m" ORDER BY created ASC, key ASC');
      h.jira.add(3, h.clock.now);
      h.clock.now += MIN;
      expect(await found(h, id)).toMatchObject({ found: true, key: "OPS-3" });
    });
  }

  it("[TC-PDFLOW-890] asks in days past one day, never for less than the time since the switch", async () => {
    const h = await issueHarness();
    const id = await save(h, { skip: SINCE }, { kind: "jira" });
    h.jira.add(1, h.clock.now + 1_000);
    h.clock.now += 400 * DAY + 90 * MIN;
    expect(await found(h, id)).toMatchObject({ found: true, key: "OPS-1" });
    expect(String(h.jira.sent[0]?.body.jql)).toContain('created >= "-402d"');
  });

  it("[TC-PDFLOW-890] an issue whose time cannot be read is passed over, not started", async () => {
    const h = await issueHarness();
    const id = await save(h, { skip: SINCE }, { kind: "jira" });
    h.jira.add(1, h.clock.now + MIN);
    h.clock.now += 5 * MIN;
    const wire = FakeJira.prototype.wire.bind(h.jira);
    h.jira.wire = (issue, fields) => wire(issue, fields.filter((field) => field !== "created"));
    expect(await found(h, id)).toMatchObject({ found: false, skipped: { reasons: { created: 1 } } });
  });
});
