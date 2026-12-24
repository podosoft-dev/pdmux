import { afterEach, describe, expect, it } from "bun:test";

import { cleanEngineRuns, flow, ORG, OWNER, type Json } from "./engine-run.fixture";
import realJudgeResult from "./fixtures/judge-result.json";
import { BUILD, reads, saveFlow, type SaveFlow } from "./issue-save.fixture";
import type { NodeRunInput } from "./node-run";
import type { WorkflowRun } from "./workflow.entity";
import type { WorkflowActor } from "./workflows.service";

/**
 * A judge run by itself is given what another run saved: where the files are, whether they go when the run succeeds, and
 * whether they were a dry run's. They are that run's files, and nothing of this is a word about the run of the one node.
 */
afterEach(cleanEngineRuns);

const PERSON: WorkflowActor = { ...OWNER, person: true };
const DAY = 24 * 60 * 60_000;
const says = (choice: string) => ({ stdout: JSON.stringify({ ...realJudgeResult, result: "{}", structured_output: { choice, reason: "Read" } }) });
/** An issue saved to the host, and a judge that is told where. */
const judged = flow(
  [
    reads({ folder: "work/one", keep: "untilSucceeded" }),
    { id: "judge", type: "agent.judge", config: { hostId: BUILD, prompt: "Read {{ nodes.read.output.saved.folder }}", choices: [{ id: "ready", description: "Go on" }, { id: "hold", description: "Stop" }] } },
  ],
  [["start", "read"], ["read", "judge"]],
);
async function alone(e: SaveFlow, from: WorkflowRun, input: Partial<NodeRunInput>): Promise<WorkflowRun> {
  const { run: { id } } = await e.service.runNode(ORG, from.workflowId, PERSON, { nodeId: "judge", ...input }, { hostPaths: true, readKey: false });
  await e.settle();
  return e.run(id);
}

describe("a judge run by itself with a save it was given", () => {
  it("[TC-PDFLOW-828] removes nothing when it succeeds: the files are the other run's, taken from it or written by hand", async () => {
    const e = await saveFlow();
    e.answers.set("claude", { stdout: "no answer" });
    const failed = await e.start(judged);
    const kept = e.host.files();
    expect([failed.status, kept]).toEqual(["failed", ["work/one/issue.md"]]);
    const { output } = (await e.steps(failed.id)).get("read")!;
    e.answers.set("claude", says("ready"));
    for (const input of [{ fromRunId: failed.id }, { given: [{ nodeId: "read", output: output as Json }] }]) {
      const run = await alone(e, failed, input);
      expect(run).toMatchObject({ status: "succeeded", onlyNodeId: "judge" });
      const given = (await e.steps(run.id)).get("read")!;
      expect(given.output).toMatchObject({ saved: { folder: "work/one", keep: "untilSucceeded" } });
      // Also when a try is asked for, and for as long as tries and looks go on.
      await e.engine.removeSaved({ runId: run.id, attempt: 0 });
      for (let day = 0; day < 4; day++) {
        await e.pass(DAY);
        await e.engine.sweep();
        await e.settle();
      }
      expect((await e.steps(run.id)).get("read")?.output).toEqual(given.output);
    }
    expect([e.host.files(), e.host.removed, e.audits.filter((entry) => entry.action.startsWith("workflow.saved."))]).toEqual([kept, [], []]);
  });

  it("[TC-PDFLOW-873] is tried again after a dry run's files are gone: they were never its own", async () => {
    const e = await saveFlow();
    e.answers.set("claude", says("hold"));
    const dry = await e.start(judged, {}, { dryRun: true, dryRunFiles: true });
    expect([dry.status, dry.dryRunFiles, e.host.files()]).toEqual(["succeeded", "removed", []]);
    e.answers.set("claude", { stdout: "no answer" });
    const run = await alone(e, dry, { fromRunId: dry.id });
    const steps = await e.steps(run.id);
    expect([run.status, steps.get("read")?.output?.saved]).toMatchObject(["failed", { temporary: true }]);
    e.answers.set("claude", says("ready"));
    await e.service.retryStep(ORG, run.id, steps.get("judge")!.id, PERSON, run.revision);
    await e.settle();
    expect((await e.steps(run.id)).get("judge")).toMatchObject({ status: "succeeded", branch: "ready" });
    expect((await e.run(run.id)).status).toBe("succeeded");
  });
});
