import { afterEach, describe, expect, it } from "bun:test";

import { cleanTeamFixtures, OWNER_SCOPE, plainFlow, teamFixture } from "./team-workflow.fixture";
import { WorkflowStep } from "./workflow.entity";

/** A reader of a shared run gets of an issue's comments what they got before the accounts behind them were read, and nothing of the accounts. */
afterEach(cleanTeamFixtures);

const at = { x: 0, y: 0 };
const ACCOUNTS = ["acc-hana", "acc-octo", "acc-flow"];
const head = { id: "12", author: "Hana Kim", authorId: "acc-hana", byApp: false, byConnection: false, createdAt: "2026-12-20T08:00:00Z" };
const issue = { key: "OPS-1", title: "One", author: "Octo", state: "To Do" };
const outputs: Record<string, Record<string, unknown>> = {
  find: { found: true, ...issue, lastComment: head, connectionAccount: "acc-flow" },
  get: { ...issue, authorId: "acc-octo", assignee: "Hana Kim", assigneeId: "acc-hana", connectionAccount: "acc-flow", commentCount: 1, comments: [{ ...head, body: "Please look 🗂", bodyTruncated: false }], lastComment: head },
};

describe("[TC-PDAUTO-648] a reader of a shared run and the accounts behind an issue's comments", () => {
  it("[TC-PDAUTO-648] reads the names, the times and the words as before, and no account; the owner reads all", async () => {
    const f = await teamFixture();
    const nodes = [
      { id: "start", type: "trigger.manual", config: {}, position: at },
      { id: "find", type: "issue.find", config: { connection: "tracker" }, position: at },
      { id: "get", type: "issue.get", config: { connection: "tracker", issue: "OPS-1" }, position: at },
    ];
    const id = await f.save(plainFlow({ nodes, edges: [{ id: "e1", from: "start", to: "find", when: "success" }, { id: "e2", from: "find", to: "get", when: "found" }] }));
    await f.share(id, "view");
    const runId = ((await (await f.start(id)).json()) as { run: { id: string } }).run.id;
    await f.db.getRepository(WorkflowStep).save(
      Object.entries(outputs).map(([nodeId, output]) => ({
        id: crypto.randomUUID(), runId, organizationId: OWNER_SCOPE, nodeId, nodeType: `issue.${nodeId}`, status: "succeeded" as const, attempt: 1, wakes: 0, branch: null, output,
        code: null, message: null, hostId: null, wakeKind: null, wakeKey: null, deadlineAt: null, wakeAt: null, dispatchId: null, decision: null, carriedFromRunId: null, cleanup: false, pass: 0, startedAt: new Date(), finishedAt: new Date(),
      })),
    );
    const read = async (): Promise<{ text: string; output: (nodeId: string) => unknown }> => {
      const text = await (await f.request("GET", `/workflows/runs/${runId}`)).text();
      const { steps } = (JSON.parse(text) as { run: { steps: Array<{ nodeId: string; output: unknown }> } }).run;
      return { text, output: (nodeId) => steps.find((step) => step.nodeId === nodeId)?.output };
    };

    f.as("member");
    const shared = await read();
    for (const account of ACCOUNTS) expect([account, shared.text.includes(account)]).toEqual([account, false]);
    expect(shared.text).not.toContain("byConnection");
    expect(shared.output("find")).toEqual({ found: true, ...issue });
    const withheld = { id: "12", author: "Hana Kim", byApp: false, createdAt: head.createdAt };
    expect(shared.output("get")).toEqual({ ...issue, assignee: "Hana Kim", commentCount: 1, comments: [{ ...withheld, body: "Please look 🗂", bodyTruncated: false }], lastComment: withheld });

    f.as("owner");
    const own = await read();
    expect([own.output("find"), own.output("get")]).toEqual([outputs.find, outputs.get]);
  });
});
