import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { actor, refusal, shareWorld, who } from "./share-world";

let world: Awaited<ReturnType<typeof shareWorld>>;
let ownerHost = "";
let ownerWorkflow = "";
beforeEach(async () => {
  world = await shareWorld();
  ownerHost = await world.host("personal:owner", "owner-box");
  ownerWorkflow = await world.workflow("personal:owner", "owner-flow");
});
afterEach(async () => world.close());

const owner = who("owner");
const member = who("member");
const manager = who("manager");

const share = (body: Record<string, unknown>, as = owner, id = "owner") => world.shares.create(as, actor(id), body);
const NOT_FOUND = { status: 404, code: "HOST_NOT_FOUND", message: "Host not found" };
const SESSION = "00000000-0000-4000-8000-00000000a001";

describe("sharing one's own personal resources", () => {
  it("[TC-PDTEAM-022] a personal host shared at view is one row in the owner's scope, granted by the owner", async () => {
    const view = await share({ resourceType: "host", hostId: ownerHost, teamId: "t1", level: "view" });
    expect(await world.rows()).toEqual([expect.objectContaining({ resourceType: "host", hostId: ownerHost, homeScope: "personal:owner", teamId: "t1", level: "view", grantedBy: "owner" })]);
    expect(view).toMatchObject({ label: "owner-box", teamName: "Team t1", grantedByName: "owner name" });
  });

  it("[TC-PDTEAM-023] a share without a level is saved at view", async () => {
    await share({ resourceType: "host", hostId: ownerHost, teamId: "t1" });
    expect((await world.rows())[0]?.level).toBe("view");
  });

  it("[TC-PDTEAM-024] a native session and a personal workflow each get a row of their own type", async () => {
    await share({ resourceType: "session", hostId: ownerHost, sessionKey: SESSION, teamId: "t1" });
    await share({ resourceType: "workflow", workflowId: ownerWorkflow, teamId: "t1", level: "run" });
    const rows = await world.rows();
    expect(rows.map((row) => [row.resourceType, row.sessionKey, row.workflowId, row.level]).sort()).toEqual([
      ["session", SESSION, null, "view"],
      ["workflow", null, ownerWorkflow, "run"],
    ]);
  });

  it("[TC-PDAUTO-898] a session shared twice, once in upper case, is one share under the id its host reports", async () => {
    await share({ resourceType: "session", hostId: ownerHost, sessionKey: SESSION.toUpperCase(), teamId: "t1" });
    await share({ resourceType: "session", hostId: ownerHost, sessionKey: SESSION, teamId: "t1" });
    expect((await world.rows()).map((row) => row.sessionKey)).toEqual([SESSION]);
  });

  it("[TC-PDTEAM-024] a session share names a native session by its UUID: a tmux id or a key with a NUL is 400 and saves nothing", async () => {
    for (const sessionKey of ["main", "%3", "00000000-0000-4000-8000-00000000a001\u0000", "\u{1F600}"]) {
      expect(await refusal(share({ resourceType: "session", hostId: ownerHost, sessionKey, teamId: "t1" }))).toMatchObject({ status: 400, code: "VALIDATION_ERROR" });
    }
    expect(await world.rows()).toEqual([]);
  });

  it("[TC-PDTEAM-080] one tmux session cannot be shared, by its id or its name: 400 and no row; its host can", async () => {
    for (const sessionKey of ["$0", "$3", "$1234567890123456", "main", "work:1"]) {
      for (const level of ["view", "operate"]) {
        expect(await refusal(share({ resourceType: "session", hostId: ownerHost, sessionKey, teamId: "t1", level, confirmOperate: true }))).toMatchObject({ status: 400, code: "VALIDATION_ERROR" });
      }
    }
    expect(await world.rows()).toEqual([]);
    await share({ resourceType: "host", hostId: ownerHost, teamId: "t1", level: "view" });
    expect((await world.rows()).map((row) => row.resourceType)).toEqual(["host"]);
  });

  it("[TC-PDTEAM-025] a level that does not fit the resource is 400 and saves nothing", async () => {
    expect((await refusal(share({ resourceType: "host", hostId: ownerHost, teamId: "t1", level: "run" }))).status).toBe(400);
    expect((await refusal(share({ resourceType: "session", hostId: ownerHost, sessionKey: SESSION, teamId: "t1", level: "run" }))).status).toBe(400);
    expect((await refusal(share({ resourceType: "workflow", workflowId: ownerWorkflow, teamId: "t1", level: "operate", confirmOperate: true }))).status).toBe(400);
    expect(await world.rows()).toEqual([]);
    const saved = await share({ resourceType: "workflow", workflowId: ownerWorkflow, teamId: "t1" });
    expect(await refusal(world.shares.update(owner, actor("owner"), saved.id, { level: "operate", confirmOperate: true }))).toMatchObject({ status: 400, code: "VALIDATION_ERROR" });
    expect((await world.rows())[0]?.level).toBe("view");
  });

  it("[TC-PDTEAM-026] someone else's host or workflow is the same 404 as one that does not exist", async () => {
    const missing = await refusal(share({ resourceType: "host", hostId: "00000000-0000-4000-8000-0000000000ff", teamId: "t1" }, member, "member"));
    expect(missing).toEqual(NOT_FOUND);
    expect(await refusal(share({ resourceType: "host", hostId: ownerHost, teamId: "t1" }, member, "member"))).toEqual(missing);
    expect(await refusal(share({ resourceType: "workflow", workflowId: ownerWorkflow, teamId: "t1" }, member, "member"))).toMatchObject({ status: 404, code: "WORKFLOW_NOT_FOUND" });
    expect(await world.rows()).toEqual([]);
  });

  it("[TC-PDTEAM-027] an organization's host and workflow cannot be shared, by an app admin either", async () => {
    const orgHost = await world.host("org-1", "org-box");
    const orgFlow = await world.workflow("org-1", "org-flow");
    const admin = who("owner", { activeOrganizationId: "org-1", admin: true });
    expect(await refusal(share({ resourceType: "host", hostId: orgHost, teamId: "t1" }, admin))).toMatchObject({ status: 403, code: "SHARE_OWNER_ONLY" });
    expect(await refusal(share({ resourceType: "workflow", workflowId: orgFlow, teamId: "t1" }, admin))).toMatchObject({ status: 403, code: "SHARE_OWNER_ONLY" });
    expect(await world.rows()).toEqual([]);
  });

  it("[TC-PDTEAM-028] a host shared to me, even at operate, is not mine to share on", async () => {
    await share({ resourceType: "host", hostId: ownerHost, teamId: "t1", level: "operate", confirmOperate: true });
    await world.setTeams("member", ["t1", "t3"]);
    expect((await world.access.host(member, ownerHost, "operate")).via).toBe("team");
    for (const teamId of ["t1", "t3"]) {
      expect(await refusal(share({ resourceType: "host", hostId: ownerHost, teamId, level: "operate", confirmOperate: true }, member, "member"))).toEqual(NOT_FOUND);
    }
    expect((await world.rows()).length).toBe(1);
  });

  it("[TC-PDTEAM-029] a team I am not in, another organization's team and no such team answer alike", async () => {
    const answers = [];
    for (const teamId of ["t3", "nope"]) answers.push(await refusal(share({ resourceType: "host", hostId: ownerHost, teamId })));
    await world.setTeams("owner", ["t2"]);
    answers.push(await refusal(share({ resourceType: "host", hostId: ownerHost, teamId: "t1" })));
    expect(answers[0]).toEqual({ status: 404, code: "TEAM_NOT_FOUND", message: "Team not found" });
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
    expect(await world.rows()).toEqual([]);
  });

  it("[TC-PDTEAM-030] sharing the same resource to the same team again changes the level of the one row", async () => {
    await share({ resourceType: "host", hostId: ownerHost, teamId: "t1" });
    await share({ resourceType: "host", hostId: ownerHost, teamId: "t1", level: "operate", confirmOperate: true });
    expect((await world.rows()).map((row) => row.level)).toEqual(["operate"]);
  });
});

describe("a share ends with its owner's membership", () => {
  it("[TC-PDTEAM-031] the owner leaving a team ends that team's shares; another team's share stays", async () => {
    await share({ resourceType: "host", hostId: ownerHost, teamId: "t1" });
    await share({ resourceType: "host", hostId: ownerHost, teamId: "t2" });
    await world.setTeams("owner", ["t2"]);
    await world.changed({ kind: "team-member-removed", organizationId: "org-1", teamId: "t1", userId: "owner" });
    expect(await refusal(world.access.host(member, ownerHost, "view"))).toEqual(NOT_FOUND);
    expect((await world.rows()).map((row) => row.teamId)).toEqual(["t2"]);
  });

  it("[TC-PDTEAM-032] the owner removed from the organization ends their shares to its teams only", async () => {
    const other = await world.host("personal:owner", "other-box");
    await world.setTeams("owner", ["t1", "t3"]);
    await share({ resourceType: "host", hostId: ownerHost, teamId: "t1" });
    await share({ resourceType: "host", hostId: other, teamId: "t3" });
    await world.setTeams("owner", ["t3"]);
    await world.changed({ kind: "member-removed", organizationId: "org-1", userId: "owner" });
    expect((await world.rows()).map((row) => row.teamId)).toEqual(["t3"]);
  });

  it("[TC-PDTEAM-033] leaving and coming back with no notice and no listing in between does not bring a share back", async () => {
    await share({ resourceType: "host", hostId: ownerHost, teamId: "t1" });
    await share({ resourceType: "session", hostId: ownerHost, sessionKey: SESSION, teamId: "t1" });
    await share({ resourceType: "workflow", workflowId: ownerWorkflow, teamId: "t1" });
    await world.setTeams("owner", ["t2"]);
    await world.setTeams("owner", ["t1", "t2"]);
    // The notice was lost and nobody listed the team's shares: the rows are still there, bound to the old membership.
    expect(await world.rows()).toHaveLength(3);
    expect(await refusal(world.access.host(member, ownerHost, "view"))).toEqual(NOT_FOUND);
    expect(await refusal(world.access.session(member, ownerHost, SESSION, "view"))).toEqual(NOT_FOUND);
    expect(await refusal(world.access.workflow(member, ownerWorkflow, "view"))).toMatchObject({ status: 404, code: "WORKFLOW_NOT_FOUND" });
    expect(await world.shares.sharedHosts(member)).toEqual([]);
    // Sharing again after coming back is a new share, bound to the new membership.
    await share({ resourceType: "host", hostId: ownerHost, teamId: "t1" });
    expect((await world.access.host(member, ownerHost, "view")).level).toBe("view");
    expect((await world.rows()).filter((row) => row.resourceType === "host")).toHaveLength(1);
    expect(world.audits.filter((entry) => entry.action === "share.end").map((entry) => (entry.metadata as { reason: string }).reason)).toEqual(["left-team"]);
  });

  it("[TC-PDTEAM-033] coming back to the team does not bring an ended share back, also when the notice was lost", async () => {
    await share({ resourceType: "host", hostId: ownerHost, teamId: "t1" });
    await world.setTeams("owner", ["t2"]);
    await world.changed({ kind: "team-member-removed", organizationId: "org-1", teamId: "t1", userId: "owner" });
    await world.setTeams("owner", ["t1", "t2"]);
    expect(await refusal(world.access.host(member, ownerHost, "view"))).toEqual(NOT_FOUND);

    // No notice this time: the next look at the team's shares ends it.
    await share({ resourceType: "host", hostId: ownerHost, teamId: "t1" });
    await world.setTeams("owner", ["t2"]);
    expect((await world.shares.ofTeam(member, "t1")).shares).toEqual([]);
    await world.setTeams("owner", ["t1", "t2"]);
    expect(await refusal(world.access.host(member, ownerHost, "view"))).toEqual(NOT_FOUND);
  });

  it("[TC-PDTEAM-037] only the person who shared changes the level or revokes; a team member cannot", async () => {
    const saved = await share({ resourceType: "host", hostId: ownerHost, teamId: "t1" });
    expect(await refusal(world.shares.update(member, actor("member"), saved.id, { level: "operate", confirmOperate: true }))).toMatchObject({ status: 403, code: "SHARE_OWNER_ONLY" });
    expect(await refusal(world.shares.revoke(member, actor("member"), saved.id))).toMatchObject({ status: 403, code: "SHARE_OWNER_ONLY" });
    expect((await world.rows()).map((row) => row.level)).toEqual(["view"]);
    // Someone outside the team does not see it at all.
    expect(await refusal(world.shares.revoke(who("stranger"), actor("stranger"), saved.id))).toMatchObject({ status: 404, code: "SHARE_NOT_FOUND" });
    await world.shares.update(owner, actor("owner"), saved.id, { level: "operate", confirmOperate: true });
    await world.shares.revoke(owner, actor("owner"), saved.id);
    expect(await world.rows()).toEqual([]);
  });

  it("[TC-PDTEAM-052] a level change holds from the next request, without signing in again", async () => {
    const saved = await share({ resourceType: "host", hostId: ownerHost, teamId: "t1" });
    expect(await refusal(world.access.host(member, ownerHost, "operate"))).toMatchObject({ status: 403, code: "SHARE_LEVEL_TOO_LOW" });
    await world.shares.update(owner, actor("owner"), saved.id, { level: "operate", confirmOperate: true });
    expect((await world.access.host(member, ownerHost, "operate")).level).toBe("operate");
    await world.shares.update(owner, actor("owner"), saved.id, { level: "view" });
    expect(await refusal(world.access.host(member, ownerHost, "operate"))).toMatchObject({ status: 403, code: "SHARE_LEVEL_TOO_LOW" });
  });
});

describe("team managers and the operate confirmation", () => {
  it("[TC-PDTEAM-152] a team manager revokes another member's share; a plain member cannot", async () => {
    const saved = await share({ resourceType: "host", hostId: ownerHost, teamId: "t1" });
    expect((await world.shares.ofTeam(manager, "t1")).canManage).toBe(true);
    expect((await world.shares.ofTeam(member, "t1")).canManage).toBe(false);
    expect((await refusal(world.shares.revoke(member, actor("member"), saved.id))).status).toBe(403);
    await world.shares.revoke(manager, actor("manager"), saved.id);
    expect(await world.rows()).toEqual([]);
  });

  it("[TC-PDTEAM-153] a team manager cannot change another member's level or share their resource", async () => {
    const saved = await share({ resourceType: "host", hostId: ownerHost, teamId: "t1" });
    expect(await refusal(world.shares.update(manager, actor("manager"), saved.id, { level: "operate", confirmOperate: true }))).toMatchObject({ status: 403, code: "SHARE_OWNER_ONLY" });
    expect(await refusal(share({ resourceType: "host", hostId: ownerHost, teamId: "t1", level: "operate", confirmOperate: true }, manager, "manager"))).toEqual(NOT_FOUND);
    expect((await world.rows()).map((row) => row.level)).toEqual(["view"]);
  });

  it("[TC-PDTEAM-164] an operate save without the confirmation is 400 and changes nothing", async () => {
    expect(await refusal(share({ resourceType: "host", hostId: ownerHost, teamId: "t1", level: "operate" }))).toMatchObject({ status: 400, code: "SHARE_CONFIRMATION_REQUIRED" });
    expect(await refusal(share({ resourceType: "session", hostId: ownerHost, sessionKey: SESSION, teamId: "t1", level: "operate", confirmOperate: "yes" }))).toMatchObject({ status: 400, code: "VALIDATION_ERROR" });
    expect(await world.rows()).toEqual([]);
    const saved = await share({ resourceType: "host", hostId: ownerHost, teamId: "t1" });
    expect(await refusal(world.shares.update(owner, actor("owner"), saved.id, { level: "operate" }))).toMatchObject({ status: 400, code: "SHARE_CONFIRMATION_REQUIRED" });
    expect(await refusal(share({ resourceType: "host", hostId: ownerHost, teamId: "t1", level: "operate" }))).toMatchObject({ status: 400 });
    expect((await world.rows()).map((row) => row.level)).toEqual(["view"]);
    // A workflow's run level is not a shell and needs no confirmation.
    await share({ resourceType: "workflow", workflowId: ownerWorkflow, teamId: "t1", level: "run" });
  });

  it("[TC-PDTEAM-063] with an API key, or with the switch off, the share routes answer as a feature that is not there", async () => {
    const key = who("owner", { apiKey: true });
    expect(await refusal(share({ resourceType: "host", hostId: ownerHost, teamId: "t1" }, key))).toMatchObject({ status: 404, code: "TEAM_SHARING_DISABLED" });
    world.switchState.on = false;
    expect(await refusal(share({ resourceType: "host", hostId: ownerHost, teamId: "t1" }))).toMatchObject({ status: 404, code: "TEAM_SHARING_DISABLED" });
    expect(await refusal(world.shares.mine(owner))).toMatchObject({ status: 404 });
    expect(await world.rows()).toEqual([]);
  });
});

describe("the audit log of shares", () => {
  it("[TC-PDTEAM-053][TC-PDTEAM-054] sharing and changing the level name the actor, the resource, the team, the level and the home scope", async () => {
    const saved = await share({ resourceType: "host", hostId: ownerHost, teamId: "t1" });
    await world.shares.update(owner, actor("owner"), saved.id, { level: "operate", confirmOperate: true });
    expect(world.audits).toEqual([
      expect.objectContaining({ action: "share.create", actorId: "owner", targetType: "host", targetId: ownerHost, metadata: expect.objectContaining({ resourceType: "host", teamId: "t1", level: "view", homeScope: "personal:owner" }) }),
      expect.objectContaining({ action: "share.level", actorId: "owner", metadata: expect.objectContaining({ from: "view", to: "operate" }) }),
    ]);
  });

  it("[TC-PDTEAM-055] a revoke names who revoked: the owner, or the team manager", async () => {
    const first = await share({ resourceType: "host", hostId: ownerHost, teamId: "t1" });
    await world.shares.revoke(owner, actor("owner"), first.id);
    const second = await share({ resourceType: "host", hostId: ownerHost, teamId: "t1" });
    await world.shares.revoke(manager, actor("manager"), second.id);
    const revokes = world.audits.filter((row) => row.action === "share.revoke");
    expect(revokes.map((row) => [row.actorId, (row.metadata as Record<string, unknown>).by])).toEqual([["owner", "owner"], ["manager", "team-manager"]]);
  });

  it("[TC-PDTEAM-056] a share that ends by itself is logged with why: leaving the team, leaving the organization", async () => {
    await share({ resourceType: "host", hostId: ownerHost, teamId: "t1" });
    await share({ resourceType: "host", hostId: ownerHost, teamId: "t2" });
    await world.setTeams("owner", ["t2"]);
    await world.changed({ kind: "team-member-removed", organizationId: "org-1", teamId: "t1", userId: "owner" });
    await world.setTeams("owner", []);
    await world.changed({ kind: "member-removed", organizationId: "org-1", userId: "owner" });
    const ended = world.audits.filter((row) => row.action === "share.end").map((row) => [(row.metadata as Record<string, unknown>).teamId, (row.metadata as Record<string, unknown>).reason]);
    expect(ended).toEqual([["t1", "left-team"], ["t2", "left-organization"]]);
  });
});
