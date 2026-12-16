import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { partialSaveMessage, SAVE_TIMEOUT_MESSAGE, withoutWrittenNames } from "../issue-trackers/issue-save-write";
import { cleanEngineRuns, ORG, type Json } from "./engine-run.fixture";
import { saveFlow, saving } from "./issue-save.fixture";
import { mcpOf, workflowRoutes, withKey, type Fixture } from "./workflow-http.fixture";

/** A save that stopped partway says which files it had written. The attachments' names come from the tracker: a read-tier key gets how many. */
setDefaultTimeout(20_000);
afterEach(cleanEngineRuns);

const NAMES = ["salary review 🦀.txt", "plan, second.txt", "third.txt"];

/** The issue, then three attachments; the third one's place is taken, so the save ends there. */
async function stoppedPartway(): Promise<{ runId: string; workflowId: string; ask: (path: string, as: "read" | "write" | "person") => Promise<Json>; overMcp: (tier: "read" | "admin") => ReturnType<typeof mcpOf> }> {
  const e = await saveFlow();
  for (const name of NAMES) e.attach(name, "words");
  e.host.put("work/one/attachments/3-third.txt", "a person's");
  const run = await e.start(saving({ folder: "work/one", attachments: true }));
  const state = { enabled: true, session: {} as Json, admins: new Set(["owner"]) };
  const handle = workflowRoutes({ service: e.service, engine: e.engine, state, audited: [], auditedBy: [] });
  return {
    runId: run.id,
    workflowId: run.workflowId,
    async ask(path, as) {
      if (as === "person") state.session = { user: { id: "owner", name: "Owner", role: "admin" }, session: { activeOrganizationId: ORG } };
      else withKey({ state } as unknown as Fixture, "key-1", "laptop", [], as);
      const answer = await handle(new Request(`http://localhost${path}`));
      expect(answer.status).toBe(200);
      return (await answer.json()) as Json;
    },
    overMcp: (tier) => mcpOf({ service: e.service } as unknown as Fixture, tier),
  };
}

const read = (run: Json): Json => (run.steps as Json[]).find((step) => step.nodeId === "read")!;

describe("[TC-PDAUTO-249] what a save wrote before it stopped, for a read-tier key", () => {
  it("[TC-PDAUTO-249] a read-tier key gets the code and the counts, on the step, on the run and in the list, over REST and MCP", async () => {
    const { runId, workflowId, ask, overMcp } = await stoppedPartway();
    const run = (await ask(`/workflows/runs/${runId}`, "read")).run as Json;
    expect(read(run)).toMatchObject({ status: "failed", code: "SAVE_CONFLICT", output: null });
    expect(read(run).message).toEndWith("Written before it stopped: 3 of 4 files");
    expect(run).toMatchObject({ status: "failed", code: "SAVE_CONFLICT", message: `read: ${String(read(run).message)}` });
    const answers = [run, await ask(`/workflows/runs?workflowId=${workflowId}`, "read"), await overMcp("read").workflowRunGet(runId), await overMcp("read").workflowRunsList({ workflowId })];
    for (const answer of answers) {
      const text = JSON.stringify(answer);
      expect(text).toContain("3 of 4 files");
      for (const name of ["salary", "second", "third", "attachments/", "issue.md"]) expect(text).not.toContain(name);
    }
  });

  it("[TC-PDAUTO-249] a person signed in and a key at `operate` read the names as before", async () => {
    const { runId, ask, overMcp } = await stoppedPartway();
    for (const run of [(await ask(`/workflows/runs/${runId}`, "person")).run as Json, (await ask(`/workflows/runs/${runId}`, "write")).run as Json, (await overMcp("admin").workflowRunGet(runId)) as Json]) {
      expect(String(read(run).message)).toContain("Written before it stopped (3 of 4 files): issue.md, attachments/1-salary review _.txt, attachments/2-plan_ second.txt");
    }
  });

  it("[TC-PDAUTO-249] the sentence of a run from before the counts were written loses its names too, and any other sentence stays", () => {
    expect(withoutWrittenNames(`${SAVE_TIMEOUT_MESSAGE}. Written before it stopped: issue.md, attachments/1-salary.txt`)).toBe(`${SAVE_TIMEOUT_MESSAGE}. Some files were written before it stopped`);
    expect(withoutWrittenNames(partialSaveMessage("The host could not take the files", ["a".repeat(400)], 2))).toBe("The host could not take the files. Written before it stopped: 1 of 2 files");
    // Whatever a name says, nothing of it is left.
    expect(withoutWrittenNames(partialSaveMessage("No", ["a\nb 🦀. Written before it stopped (9 of 9 files): c"], 3))).toBe("No. Written before it stopped: 1 of 3 files");
    expect(withoutWrittenNames("The command ended with 2")).toBe("The command ended with 2");
  });
});
