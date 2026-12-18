import { afterEach, describe, expect, it } from "bun:test";

import { cleanTeamFixtures, teamFixture } from "./team-workflow.fixture";

/** Why a queued run waits, as its owner and as a team member reading it through a share (`run-redaction.ts`). */
afterEach(cleanTeamFixtures);

describe("why a queued run waits, read through a team share", () => {
  it("[TC-PDAUTO-289] the owner reads the limit and the open count; a member reads the code alone, in the run and in the list", async () => {
    const f = await teamFixture();
    const id = await f.save();
    const response = await f.start(id);
    expect(response.status).toBe(202);
    const runId = ((await response.json()) as { run: { id: string } }).run.id;
    await f.share(id, "view");
    const read = async () => ({
      run: ((await (await f.request("GET", `/workflows/runs/${runId}`)).json()) as { run: { queueReason?: unknown } }).run.queueReason,
      list: ((await (await f.request("GET", `/workflows/runs?workflowId=${id}`)).json()) as { runs: Array<{ id: string; queueReason?: unknown }> }).runs.find((run) => run.id === runId)?.queueReason,
    });

    f.queued.set(runId, { code: "OWNER_LIMIT", limit: 5, open: 5 });
    f.as("owner");
    expect(await read()).toEqual({ run: { code: "OWNER_LIMIT", limit: 5, open: 5 }, list: { code: "OWNER_LIMIT", limit: 5, open: 5 } });
    f.as("member");
    expect(await read()).toEqual({ run: { code: "OWNER_LIMIT" }, list: { code: "OWNER_LIMIT" } });

    // The workflow's own limit goes the same way, and a reason with no numbers is as it was.
    f.queued.set(runId, { code: "WORKFLOW_LIMIT", limit: 2, open: 2 });
    expect(await read()).toEqual({ run: { code: "WORKFLOW_LIMIT" }, list: { code: "WORKFLOW_LIMIT" } });
    f.queued.set(runId, { code: "WORKFLOWS_OFF" });
    expect(await read()).toEqual({ run: { code: "WORKFLOWS_OFF" }, list: { code: "WORKFLOWS_OFF" } });
  });
});
