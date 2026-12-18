import { afterEach, describe, expect, it } from "bun:test";

import { cleanTeamFixtures, plainFlow, teamFixture, type TeamFixture } from "./team-workflow.fixture";

/** The workflow list and the approval list with team sharing on and off (`team-access.ts`, `listWorkflows`, `listApprovals`). */
afterEach(cleanTeamFixtures);

const ORG = { session: { activeOrganizationId: "org-1" } };
type Entry = { id: string; name: string; sharing?: { origin: string; share?: unknown; sharedWith?: unknown } };

async function workflows(f: TeamFixture): Promise<Entry[]> {
  return ((await (await f.request("GET", "/workflows")).json()) as { workflows: Entry[] }).workflows;
}

async function approvals(f: TeamFixture, as: string, extra: Record<string, unknown> = {}): Promise<string[]> {
  f.as(as, extra);
  return ((await (await f.request("GET", "/workflows/approvals")).json()) as { approvals: Array<{ stepId: string }> }).approvals.map((approval) => approval.stepId);
}

/** A workflow shared with `t1` at run, and a run of it the member started, waiting for an approval naming `approvers`. */
async function waiting(approvers: string[]): Promise<{ f: TeamFixture; stepId: string }> {
  const f = await teamFixture();
  const id = await f.save(plainFlow({ nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
    { id: "gate", type: "approval", config: { title: "Ship?", options: [{ id: "go", label: "Go" }], approvers }, position: { x: 0, y: 0 } },
  ], edges: [{ id: "e1", from: "start", to: "gate", when: "success" }] }));
  await f.share(id, "run");
  f.as("member");
  const runId = ((await (await f.start(id)).json()) as { run: { id: string } }).run.id;
  return { f, stepId: await f.waitingApproval(runId, approvers) };
}

describe("the workflow list", () => {
  it("[TC-PDTEAM-140] a shared workflow is listed once with its team and level; my own say whom they are shared with; editing it stays the owner's", async () => {
    const f = await teamFixture();
    f.state.teams.owner = ["t1", "t2"];
    const shared = await f.save();
    await f.share(shared, "view");
    await f.share(shared, "run", "t2");
    f.state.teams.member = ["t1", "t2"];
    f.as("member");
    const mine = ((await (await f.request("POST", "/workflows", { definition: plainFlow({ name: "Mine" }) })).json()) as { id: string }).id;
    expect((await workflows(f)).map(({ id, sharing }) => ({ id, sharing }))).toEqual([
      { id: mine, sharing: { origin: "personal" } },
      { id: shared, sharing: { origin: "team", share: { teamId: "t2", teamName: "t2", level: "run" } } },
    ]);
    expect((await f.request("DELETE", `/workflows/${shared}`)).status).toBe(403);
    f.as("owner");
    expect((await workflows(f)).map(({ id, sharing }) => ({ id, sharing }))).toEqual([
      { id: shared, sharing: { origin: "personal", sharedWith: [{ teamId: "t1", teamName: "t1", level: "view" }, { teamId: "t2", teamName: "t2", level: "run" }] } },
    ]);
  });

  it("[TC-PDTEAM-074] on the phone a shared workflow is not listed, read or run, with or without an organization active", async () => {
    const f = await teamFixture();
    const id = await f.save();
    await f.share(id, "run");
    f.as("member");
    expect((await workflows(f)).map((entry) => entry.id)).toContain(id);
    for (const session of [{ clientApp: "pdmux-ios" }, { clientApp: "pdmux-ios", activeOrganizationId: "org-1" }]) {
      f.as("member", { session });
      const listed = await workflows(f);
      expect(listed.map((entry) => entry.id)).not.toContain(id);
      expect(listed.every((entry) => !("sharing" in entry) && !("origin" in entry))).toBe(true);
      expect((await f.request("GET", `/workflows/${id}`)).status).toBe(404);
      expect((await f.start(id)).status).toBe(404);
    }
  });

  it("[TC-PDTEAM-134] with an organization active my personal workflows stay in the list as mine", async () => {
    const f = await teamFixture();
    const id = await f.save();
    f.as("owner", ORG);
    expect((await workflows(f)).map(({ id: listed, sharing }) => ({ id: listed, origin: sharing?.origin }))).toEqual([{ id, origin: "personal" }]);
  });

  it("[TC-PDTEAM-144] with the switch off the list is the session's one scope with no new field", async () => {
    const f = await teamFixture();
    const id = await f.save();
    await f.share(id, "run");
    f.state.sharing = false;
    f.as("owner");
    const own = await workflows(f);
    expect(own.map((entry) => [entry.id, "sharing" in entry, "origin" in entry, "sharedWith" in entry])).toEqual([[id, false, false, false]]);
    f.as("member");
    expect(await workflows(f)).toEqual([]);
    f.as("owner", ORG);
    expect(await workflows(f)).toEqual([]);
  });
});

describe("the approval list", () => {
  it("[TC-PDTEAM-124] an approver the approval names, in the owner's team, sees it; the member who started it and a stranger do not", async () => {
    const { f, stepId } = await waiting(["other"]);
    expect(await approvals(f, "other")).toEqual([stepId]);
    expect(await approvals(f, "other", ORG)).toEqual([stepId]);
    expect(await approvals(f, "member")).toEqual([]);
    expect(await approvals(f, "stranger")).toEqual([]);
    // The owner sees their own personal run's approval with an organization active.
    expect(await approvals(f, "owner", ORG)).toEqual([stepId]);
  });

  it("[TC-PDTEAM-126] a named approver who is no longer the owner's teammate neither sees it nor answers it, like a stranger", async () => {
    const { f, stepId } = await waiting(["other"]);
    f.state.teams.other = [];
    expect(await approvals(f, "other")).toEqual([]);
    const answer = await f.request("POST", `/workflows/approvals/${stepId}`, { option: "go" });
    expect([answer.status, ((await answer.json()) as { error?: { code?: string } }).error?.code]).toEqual([404, "APPROVAL_NOT_FOUND"]);
    expect((await f.step(stepId)).decision).toBeNull();
  });

  it("[TC-PDTEAM-144] with the switch off a named approver sees nothing of another person's scope", async () => {
    const { f } = await waiting(["other"]);
    f.state.sharing = false;
    expect(await approvals(f, "other")).toEqual([]);
    expect(await approvals(f, "owner", ORG)).toEqual([]);
  });
});
