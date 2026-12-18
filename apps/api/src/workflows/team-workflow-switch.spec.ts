import { afterEach, describe, expect, it } from "bun:test";
import { ResourceShare } from "../fleet/resource-share.entity";
import { cleanTeamFixtures, teamFixture, type TeamFixture } from "./team-workflow.fixture";

/**
 * Workflows with the sharing switch off while share rows are still stored: production runs in exactly this
 * state, so every answer must be the one it was before sharing existed (`team-access.ts`, `listWorkflows`).
 */
afterEach(cleanTeamFixtures);

/** Status and body of one request as `as`, with time stamps and ids that differ by run masked. */
async function answer(f: TeamFixture, as: string, method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
  f.as(as);
  const response = await f.request(method, path, body);
  const text = await response.text();
  return { status: response.status, body: text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) as unknown : text };
}

const runCount = async (f: TeamFixture): Promise<number> => (await f.db.query(`SELECT COUNT(*) AS "n" FROM "workflow_runs"`) as { n: number }[])[0]?.n ?? 0;
const shareRows = async (f: TeamFixture): Promise<ResourceShare[]> => f.db.getRepository(ResourceShare).find({ order: { id: "ASC" } });

describe("a shared workflow with the sharing switch off", () => {
  it("[TC-PDTEAM-004] a member's read and start are the 404 of no such workflow and no run is made", async () => {
    const f = await teamFixture();
    const id = await f.save();
    await f.share(id, "run");
    f.state.sharing = false;
    const none = await answer(f, "member", "GET", `/workflows/${crypto.randomUUID()}`);
    expect(none.status).toBe(404);
    expect(await answer(f, "member", "GET", `/workflows/${id}`)).toEqual(none);
    const before = await runCount(f);
    const started = await answer(f, "member", "POST", `/workflows/${id}/runs`, { inputs: {} });
    expect(started).toEqual(await answer(f, "member", "POST", `/workflows/${crypto.randomUUID()}/runs`, { inputs: {} }));
    expect(started.status).toBe(404);
    expect(await runCount(f)).toBe(before);
    expect(f.starts).toEqual([]);
  });

  it("[TC-PDTEAM-005] a member's workflow list is the one it is with no share row at all, with no sharing field", async () => {
    const f = await teamFixture();
    const id = await f.save();
    f.state.sharing = false;
    const without = await answer(f, "member", "GET", "/workflows");
    await f.share(id, "run");
    const withRows = await answer(f, "member", "GET", "/workflows");
    expect(withRows).toEqual(without);
    expect(JSON.stringify(withRows.body)).not.toContain("sharing");
    expect(JSON.stringify(withRows.body)).not.toContain(id);
  });

  it("[TC-PDTEAM-006] the owner's list, workflow and run read the same with share rows as without, with no sharing field", async () => {
    const f = await teamFixture();
    const id = await f.save();
    f.state.sharing = false;
    f.as("owner");
    const runId = ((await (await f.start(id)).json()) as { run: { id: string } }).run.id;
    const reads = async (): Promise<unknown[]> => [
      await answer(f, "owner", "GET", "/workflows"),
      await answer(f, "owner", "GET", `/workflows/${id}`),
      await answer(f, "owner", "GET", `/workflows/runs/${runId}`),
    ];
    const without = await reads();
    await f.share(id, "run");
    await f.share(id, "view", "t2");
    const withRows = await reads();
    expect(withRows).toEqual(without);
    for (const read of withRows) {
      expect((read as { status: number }).status).toBe(200);
      expect(JSON.stringify(read)).not.toMatch(/sharing|sharedWith|"origin"/);
    }
  });
});

describe("turning the switch off and on again", () => {
  it("[TC-PDTEAM-010] keeps the share rows, and the same member reads and starts the workflow at the same level again", async () => {
    const f = await teamFixture();
    const id = await f.save();
    await f.share(id, "view");
    const viewing = async (): Promise<[number, number]> => [
      (await answer(f, "member", "GET", `/workflows/${id}`)).status,
      (await answer(f, "member", "POST", `/workflows/${id}/runs`, { inputs: {} })).status,
    ];
    const on = await viewing();
    const rows = await shareRows(f);
    f.state.sharing = false;
    expect(await viewing()).toEqual([404, 404]);
    expect(await shareRows(f)).toEqual(rows);
    f.state.sharing = true;
    // At view: it reads, and a start is refused, as before the switch went off.
    expect(await viewing()).toEqual(on);
    expect(on[0]).toBe(200);
    expect(on[1]).not.toBe(201);
    const list = (await answer(f, "member", "GET", "/workflows")).body as { workflows: Array<{ id: string; sharing?: { share?: { level?: string } } }> };
    expect(list.workflows.find((entry) => entry.id === id)?.sharing?.share?.level).toBe("view");
  });
});

describe("deleting a shared workflow", () => {
  it("[TC-PDTEAM-035] on SQLite, which has no foreign key, removes the workflow's share rows too", async () => {
    const f = await teamFixture();
    const id = await f.save();
    const other = await f.save();
    await f.share(id, "run");
    await f.share(id, "view", "t2");
    await f.share(other, "view");
    expect((await answer(f, "owner", "DELETE", `/workflows/${id}`)).status).toBe(200);
    expect((await shareRows(f)).map((row) => row.workflowId)).toEqual([other]);
  });
});
