import { afterEach, describe, expect, it } from "bun:test";

import { cleanTeamFixtures, plainFlow, teamFixture } from "./team-workflow.fixture";
import { WorkflowRun } from "./workflow.entity";

/** What a run in a lock group waits for, as its owner and as a team member reading it through a share (`run-redaction.ts`). */
afterEach(cleanTeamFixtures);

type Group = { name: string; state: string; since: string | null; blockedBy: Array<{ runId: string; workflowName: string | null }>; ahead?: number };
interface Read { group: Group }

describe("a run in line for its lock group, read through a team share", () => {
  it("[TC-PDTEAM-200] the owner reads which runs are ahead; a member reads how many, in the run and in the list", async () => {
    const f = await teamFixture();
    const runs = f.db.getRepository(WorkflowRun);
    const started = async (name: string): Promise<{ id: string; runId: string }> => {
      const id = await f.save(plainFlow({ name }));
      const response = await f.start(id);
      expect(response.status).toBe(202);
      return { id, runId: ((await response.json()) as { run: { id: string } }).run.id };
    };
    const [holder, earlier, shared] = [await started("Pay out salaries"), await started("Close the books"), await started("Deploy")];
    const use = { lockGroup: "database", lockMode: "exclusive" as const };
    await runs.update({ id: holder.runId }, { ...use, status: "running", lockTakenAt: new Date(1_000) });
    await runs.update({ id: earlier.runId }, { ...use, lockWaiting: true, lockWaitSince: new Date(2_000) });
    await runs.update({ id: shared.runId }, { ...use, lockWaiting: true, lockWaitSince: new Date(3_000) });
    await f.share(shared.id, "view");
    const read = async (): Promise<string[]> => [
      await (await f.request("GET", `/workflows/runs/${shared.runId}`)).text(),
      await (await f.request("GET", `/workflows/runs?workflowId=${shared.id}`)).text(),
    ];
    const groups = ([run = "", list = ""]: string[]): Group[] => [(JSON.parse(run) as { run: Read }).run.group, ...(JSON.parse(list) as { runs: Read[] }).runs.map((one) => one.group)];

    f.as("owner");
    const own = groups(await read());
    expect(own).toHaveLength(2);
    for (const group of own) {
      expect(group.blockedBy.map(({ runId, workflowName }) => [runId, workflowName])).toEqual([[holder.runId, "Pay out salaries"], [earlier.runId, "Close the books"]]);
      expect(group).not.toHaveProperty("ahead");
    }

    f.as("member");
    const answers = await read();
    for (const group of groups(answers)) expect(group).toMatchObject({ name: "database", state: "waiting", since: new Date(3_000).toISOString(), blockedBy: [], ahead: 2 });
    for (const secret of ["Pay out salaries", "Close the books", holder.id, holder.runId, earlier.id, earlier.runId]) {
      for (const answer of answers) expect(answer).not.toContain(secret);
    }
  });
});
