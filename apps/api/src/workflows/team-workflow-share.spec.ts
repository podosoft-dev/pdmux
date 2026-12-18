import { afterEach, describe, expect, it } from "bun:test";

import { apiKeySessionRecord } from "../auth/api-key-policy";
import { cleanTeamFixtures, OWNER_SCOPE, plainFlow, teamFixture, type TeamFixture } from "./team-workflow.fixture";

/** A team member views and runs a workflow shared with their team, and nothing more (`team-access.ts`). */
afterEach(cleanTeamFixtures);

async function code(response: Response): Promise<[number, string | null]> {
  const body = (await response.json().catch(() => null)) as { error?: { code?: string } } | null;
  return [response.status, body?.error?.code ?? null];
}

async function started(f: TeamFixture, workflowId: string): Promise<string> {
  const response = await f.start(workflowId);
  expect(response.status).toBe(202);
  return ((await response.json()) as { run: { id: string } }).run.id;
}

describe("a member reads a shared workflow", () => {
  it("[TC-PDTEAM-109] at view: the workflow, its versions, a version and its runs answer 200, read in the owner's scope", async () => {
    const f = await teamFixture();
    const id = await f.save();
    const runId = await started(f, id);
    await f.share(id, "view");
    f.as("member");
    expect((await f.request("GET", `/workflows/${id}`)).status).toBe(200);
    expect((await f.request("GET", `/workflows/${id}/versions`)).status).toBe(200);
    expect((await f.request("GET", `/workflows/${id}/versions/1`)).status).toBe(200);
    const run = await f.request("GET", `/workflows/runs/${runId}`);
    expect(run.status).toBe(200);
    expect(((await run.json()) as { run: { workflowId: string } }).run.workflowId).toBe(id);
    // With the switch off the same reads are the 404 of no such workflow.
    f.state.sharing = false;
    expect(await code(await f.request("GET", `/workflows/${id}`))).toEqual([404, "WORKFLOW_NOT_FOUND"]);
    expect(await code(await f.request("GET", `/workflows/runs/${runId}`))).toEqual([404, "RUN_NOT_FOUND"]);
  });

  it("[TC-PDTEAM-110] no answer a member reads holds the webhook's address, its token or its signing secret", async () => {
    const f = await teamFixture();
    const id = await f.save(plainFlow({ nodes: [{ id: "start", type: "trigger.webhook", config: { signature: true }, position: { x: 0, y: 0 } }, { id: "later", type: "delay", config: { ms: 1_000 }, position: { x: 0, y: 0 } }] }));
    const rotated = (await (await f.request("POST", `/workflows/${id}/webhook`)).json()) as { url: string; token: string; secret: string };
    expect(rotated.secret.length).toBeGreaterThan(10);
    const runId = await started(f, id);
    for (const level of ["view", "run"] as const) {
      await f.unshare(id);
      await f.share(id, level);
      f.as("member");
      const read = [
        await (await f.request("GET", `/workflows/${id}`)).text(),
        await (await f.request("GET", `/workflows/${id}/versions`)).text(),
        await (await f.request("GET", `/workflows/${id}/versions/1`)).text(),
        await (await f.request("GET", `/workflows/runs/${runId}`)).text(),
        await (await f.request("GET", `/workflows/runs?workflowId=${id}`)).text(),
      ].join("\n");
      expect(read).toContain(id);
      for (const secret of [rotated.url, rotated.token, rotated.secret]) expect(read).not.toContain(secret);
      f.as("owner");
    }
  });

  it("[TC-PDTEAM-118] the member's run list holds the shared workflow's runs and none of the owner's other runs", async () => {
    const f = await teamFixture();
    const shared = await f.save();
    const unshared = await f.save(plainFlow({ name: "Private" }));
    const sharedRun = await started(f, shared);
    const privateRun = await started(f, unshared);
    await f.share(shared, "view");
    f.as("member");
    const listed = (await (await f.request("GET", `/workflows/runs?workflowId=${shared}`)).json()) as { runs: Array<{ id: string }> };
    expect(listed.runs.map((run) => run.id)).toEqual([sharedRun]);
    // The other workflow's runs: not by its filter, not by the member's own list, not by id.
    expect(((await (await f.request("GET", `/workflows/runs?workflowId=${unshared}`)).json()) as { runs: unknown[] }).runs).toEqual([]);
    expect(((await (await f.request("GET", "/workflows/runs")).json()) as { runs: unknown[] }).runs).toEqual([]);
    expect(await code(await f.request("GET", `/workflows/runs/${privateRun}`))).toEqual([404, "RUN_NOT_FOUND"]);
  });
});

describe("a member runs a shared workflow", () => {
  it("[TC-PDTEAM-111] at view a start is refused and no run is made", async () => {
    const f = await teamFixture();
    const id = await f.save();
    await f.share(id, "view");
    f.as("member");
    expect(await code(await f.start(id))).toEqual([403, "SHARE_LEVEL_TOO_LOW"]);
    expect(f.starts).toEqual([]);
  });

  it("[TC-PDTEAM-112] at run a signed-in member's start makes a run owned by the owner, in the owner's scope, started by the member", async () => {
    const f = await teamFixture();
    const id = await f.save();
    await f.share(id, "run");
    f.as("member");
    const run = await f.run(await started(f, id));
    expect([run.organizationId, run.ownerId, run.startedById]).toEqual([OWNER_SCOPE, "owner", "member"]);
    expect(f.starts).toEqual([{ workflowScope: OWNER_SCOPE, workflowOwner: "owner", startedBy: "member" }]);
  });

  it("[TC-PDTEAM-064] a member's API key reads and starts nothing shared: 404 and no run", async () => {
    const f = await teamFixture();
    const id = await f.save();
    await f.share(id, "run");
    const key = { keyId: "k1", name: "laptop", userId: "member", tier: "write", scopes: [], organizationId: "personal:member" };
    f.as("member", { apiKey: key });
    expect(await code(await f.request("GET", `/workflows/${id}`))).toEqual([404, "WORKFLOW_NOT_FOUND"]);
    expect(await code(await f.start(id))).toEqual([404, "WORKFLOW_NOT_FOUND"]);
    expect(f.starts).toEqual([]);
    // A session the auth layer built from the key, without the key beside it, is refused the same way.
    f.as("member", { session: apiKeySessionRecord(key as never, new Date(Date.now() + 60_000)) });
    expect(await code(await f.start(id))).toEqual([404, "WORKFLOW_NOT_FOUND"]);
    expect(f.starts).toEqual([]);
  });

  it("[TC-PDTEAM-113] a member's inputs are checked as the owner's are: a missing required input is 400", async () => {
    const f = await teamFixture();
    const id = await f.save(plainFlow({ inputs: [{ key: "target", label: "Target", type: "string", required: true }] }));
    await f.share(id, "run");
    f.as("member");
    expect(await code(await f.start(id, {}))).toEqual(await (async () => {
      f.as("owner");
      const owner = await code(await f.start(id, {}));
      f.as("member");
      return owner;
    })());
    expect((await code(await f.start(id, {})))[0]).toBe(400);
    expect(f.starts).toEqual([]);
    expect((await f.start(id, { target: "web" })).status).toBe(202);
  });

  it("[TC-PDTEAM-112] a workflow the owner turned off stays off for a member", async () => {
    const f = await teamFixture();
    const id = await f.save();
    expect((await f.request("PATCH", `/workflows/${id}`, { enabled: false })).status).toBe(200);
    await f.share(id, "run");
    f.as("member");
    expect(await code(await f.start(id))).toEqual([409, "WORKFLOW_DISABLED"]);
    expect(f.starts).toEqual([]);
  });

  it("[TC-PDTEAM-114][TC-PDTEAM-115] a member cancels a run they started, and nobody else's", async () => {
    const f = await teamFixture();
    const id = await f.save();
    const owners = await started(f, id);
    await f.share(id, "run");
    f.as("other");
    const others = await started(f, id);
    f.as("member");
    const mine = await started(f, id);
    expect((await f.request("POST", `/workflows/runs/${mine}/cancel`, {})).status).toBe(200);
    expect((await f.run(mine)).status).toBe("cancelled");
    for (const runId of [owners, others]) {
      expect(await code(await f.request("POST", `/workflows/runs/${runId}/cancel`, {}))).toEqual([403, "WORKFLOW_FORBIDDEN"]);
      expect((await f.run(runId)).status).toBe("queued");
    }
    // At view not even one's own: a share that went down to view.
    await f.unshare(id);
    await f.share(id, "view");
    const later = await f.run(mine);
    expect(later.status).toBe("cancelled");
    expect(await code(await f.request("POST", `/workflows/runs/${others}/cancel`, {}))).toEqual([403, "SHARE_LEVEL_TOO_LOW"]);
  });

  it("[TC-PDTEAM-116] at any level editing, deleting, exporting, the webhook and a trace are refused and the workflow does not change", async () => {
    const f = await teamFixture();
    const id = await f.save();
    for (const level of ["view", "run"] as const) {
      await f.unshare(id);
      await f.share(id, level);
      f.as("member");
      const tries: Array<[string, string, unknown]> = [
        ["PUT", `/workflows/${id}`, { definition: plainFlow({ name: "Changed" }) }],
        ["PATCH", `/workflows/${id}`, { enabled: false }],
        ["DELETE", `/workflows/${id}`, undefined],
        ["GET", `/workflows/${id}/export`, undefined],
        ["POST", `/workflows/${id}/webhook`, undefined],
        ["POST", `/workflows/${id}/trace`, {}],
        ["POST", `/workflows/${id}/node-runs`, { nodeId: "later" }],
      ];
      for (const [method, path, body] of tries) expect([method, path, await code(await f.request(method, path, body))]).toEqual([method, path, [403, "SHARE_LEVEL_TOO_LOW"]]);
      f.as("owner");
      const kept = (await (await f.request("GET", `/workflows/${id}`)).json()) as { workflow: { name: string; enabled: boolean; currentVersion: number } };
      expect([kept.workflow.name, kept.workflow.enabled, kept.workflow.currentVersion]).toEqual(["Deploy", true, 1]);
    }
    // Nobody else's team hears that it is there.
    f.as("stranger");
    expect(await code(await f.request("PUT", `/workflows/${id}`, { definition: plainFlow() }))).toEqual([404, "WORKFLOW_NOT_FOUND"]);
  });

  it("[TC-PDTEAM-117] even on a run the member started, editing, pausing, retrying and skipping are refused", async () => {
    const f = await teamFixture();
    const id = await f.save();
    await f.share(id, "run");
    f.as("member");
    const runId = await started(f, id);
    const stepId = crypto.randomUUID();
    const tries: Array<[string, unknown]> = [
      [`/workflows/runs/${runId}/edits`, { revision: 0, action: "delete", nodeId: "later" }],
      [`/workflows/runs/${runId}/pause`, { revision: 0 }],
      [`/workflows/runs/${runId}/resume`, { revision: 0 }],
      [`/workflows/runs/${runId}/start-now`, { revision: 0 }],
      [`/workflows/runs/${runId}/continue`, { nodeId: "later" }],
      [`/workflows/runs/${runId}/cleanup/stop`, undefined],
      [`/workflows/runs/${runId}/steps/${stepId}/retry`, { revision: 0 }],
      [`/workflows/runs/${runId}/steps/${stepId}/skip`, { revision: 0 }],
    ];
    for (const [path, body] of tries) expect([path, await code(await f.request("POST", path, body))]).toEqual([path, [403, "SHARE_LEVEL_TOO_LOW"]]);
    const run = await f.run(runId);
    expect([run.status, run.revision]).toEqual(["queued", 0]);
  });

  it("[TC-PDTEAM-119] after the owner saves a new version the share holds and a member starts that version", async () => {
    const f = await teamFixture();
    const id = await f.save();
    await f.share(id, "run");
    expect((await f.request("PUT", `/workflows/${id}`, { definition: plainFlow({ name: "Deploy v2" }) })).status).toBe(200);
    f.as("member");
    const run = await f.run(await started(f, id));
    expect(run.version).toBe(2);
  });
});
