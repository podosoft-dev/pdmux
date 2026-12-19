import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { holding, ORG, OWNER } from "./run-places.fixture";
import { cleanFixtures, fixture, mcpOf, withKey, type Fixture } from "./workflow-http.fixture";
import { WorkflowRun, type WorkflowCleanupStatus, type WorkflowRunStatus } from "./workflow.entity";

setDefaultTimeout(20_000);
afterEach(cleanFixtures);

const OPEN = ["pending", "queued", "running", "paused", "needs-attention"] as const;
const ENDED = ["succeeded", "failed", "cancelled", "handed-over"] as const;

async function runs(f: Fixture, workflowId: string, ends: ReadonlyArray<{ status: WorkflowRunStatus; cleanupStatus?: WorkflowCleanupStatus; checkOnly?: boolean }>): Promise<string[]> {
  const ids: string[] = [];
  for (const end of ends) {
    const run = await f.service.runManual(ORG, workflowId, OWNER, {});
    await f.db.getRepository(WorkflowRun).update({ id: run.id }, end);
    ids.push(run.id);
  }
  return ids;
}

const made = async (f: Fixture, name = "Issue"): Promise<string> => (await f.service.create(ORG, OWNER, holding(name))).id;
const each = (statuses: readonly WorkflowRunStatus[]): Array<{ status: WorkflowRunStatus }> => statuses.map((status) => ({ status }));

interface Page { runs: Array<{ id: string; status: string }>; quietHidden: number; total?: number }

async function list(f: Fixture, query: string): Promise<Page> {
  const answer = await f.get(`/workflows/runs?${query}`);
  expect(answer.status).toBe(200);
  return await answer.json() as Page;
}

const ids = (page: Page): string[] => page.runs.map((run) => run.id).sort();

describe("status=open in the run list", () => {
  it("[TC-PDFLOW-732] lists the runs of every status that has not ended", async () => {
    const f = await fixture();
    const workflowId = await made(f);
    const open = await runs(f, workflowId, each(OPEN));
    await runs(f, workflowId, each(ENDED));
    const page = await list(f, `workflowId=${workflowId}&status=open`);
    expect(ids(page)).toEqual([...open].sort());
    expect(page.runs.map((run) => run.status).sort()).toEqual([...OPEN].sort());
    expect(page.total).toBe(5);
  });

  it("[TC-PDFLOW-733] lists a failed or cancelled run while its clean-up runs", async () => {
    const f = await fixture();
    const workflowId = await made(f);
    const cleaning = await runs(f, workflowId, [{ status: "failed", cleanupStatus: "running" }, { status: "cancelled", cleanupStatus: "running" }]);
    const page = await list(f, "status=open");
    expect(ids(page)).toEqual([...cleaning].sort());
    expect(page.total).toBe(2);
  });

  it("[TC-PDFLOW-734] leaves out runs that have ended, clean-up and all", async () => {
    const f = await fixture();
    const workflowId = await made(f);
    await runs(f, workflowId, [...each(ENDED), { status: "failed", cleanupStatus: "succeeded" }, { status: "cancelled", cleanupStatus: "failed" }, { status: "succeeded", checkOnly: true }]);
    expect(await list(f, "status=open")).toEqual({ runs: [], quietHidden: 0, total: 0 });
    expect(await list(f, "status=open&checkOnly=show")).toEqual({ runs: [], quietHidden: 0, total: 0 });
  });

  it("[TC-PDFLOW-735] total is the number of open runs, also when a page holds fewer", async () => {
    const f = await fixture();
    const workflowId = await made(f);
    await runs(f, workflowId, [...each(OPEN), { status: "failed", cleanupStatus: "running" }, ...each(ENDED)]);
    const other = await made(f, "Other");
    await runs(f, other, each(["running"]));
    const page = await list(f, `workflowId=${workflowId}&status=open&limit=2`);
    expect([page.runs.length, page.total]).toEqual([2, 6]);
    expect((await list(f, "status=open&limit=1&checkOnly=show")).total).toBe(7);
  });

  it("[TC-PDFLOW-736] a read-tier key asks it, over REST and over MCP", async () => {
    const f = await fixture();
    await runs(f, await made(f), each(["running", "succeeded"]));
    const over = await mcpOf(f, "read").workflowRunsList({ status: "open" }) as Page;
    expect([over.runs.length, over.total]).toEqual([1, 1]);
    // [TC-PDMCP-173] the tool and the route answer the same.
    expect([ids(over), over.total]).toEqual([ids(await list(f, "status=open")), 1]);
    withKey(f, "key-r", "monitor", [], "read");
    const page = await list(f, "status=open");
    expect([page.runs.length, page.total]).toEqual([1, 1]);
  });

  it("[TC-PDFLOW-737] another organization's workflow is an empty list and a total of 0", async () => {
    const f = await fixture();
    const mine = await made(f);
    const theirs = (await f.service.create("org-2", OWNER, holding("Theirs"))).id;
    // One that is going on, and one whose clean-up is: both are the other organization's.
    for (const id of await runs(f, mine, [{ status: "running" }, { status: "failed", cleanupStatus: "running" }])) {
      await f.db.getRepository(WorkflowRun).update({ id }, { organizationId: "org-2", workflowId: theirs });
    }
    for (const workflowId of [theirs, randomUUID()]) expect(await list(f, `workflowId=${workflowId}&status=open`)).toEqual({ runs: [], quietHidden: 0, total: 0 });
    expect((await list(f, "status=open")).total).toBe(0);
  });

  it("[TC-PDFLOW-738] a list of one status, or of none, answers what it did", async () => {
    const f = await fixture();
    const workflowId = await made(f);
    await runs(f, workflowId, [...each(OPEN), { status: "failed", cleanupStatus: "running" }, { status: "succeeded", checkOnly: true }, { status: "succeeded" }]);
    for (const status of OPEN) {
      const page = await list(f, `status=${status}`);
      expect(page.runs.map((run) => run.status)).toEqual([status]);
      expect(Object.keys(page).sort()).toEqual(["quietHidden", "runs"]);
    }
    const succeeded = await list(f, "status=succeeded");
    expect([succeeded.runs.length, succeeded.quietHidden]).toEqual([1, 1]);
    const all = await list(f, "");
    expect([all.runs.length, all.quietHidden, all.total]).toEqual([7, 1, undefined]);
  });

  it("[TC-PDFLOW-739] an unknown status is refused", async () => {
    const f = await fixture();
    for (const status of ["opened", "OPEN", "open,running"]) {
      const answer = await f.get(`/workflows/runs?status=${status}`);
      expect([status, answer.status, await answer.json()]).toMatchObject([status, 400, { error: { code: "VALIDATION_ERROR" } }]);
    }
  });
});
