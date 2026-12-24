import { afterAll, afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { engineFlow, engineHarness, HOST, ORG, OWNER, type EngineHarness } from "./engine.fixture";
import { dropSchema } from "./issue-flow.fixture";
import type { NodeRunInput } from "./node-run";
import type { RunView, WorkflowActor } from "./workflows.service";

/** What a run of one judge leaves alone: the people who get notices, the steps whose values were put in, and the schedule. */

setDefaultTimeout(20_000);
type Json = Record<string, unknown>;

const PERSON: WorkflowActor = { ...OWNER, person: true };
const CLI = "claude";

const open: EngineHarness[] = [];
async function harness(): Promise<EngineHarness> {
  const made = await engineHarness();
  open.push(made);
  return made;
}
afterEach(async () => {
  for (const one of open.splice(0)) await one.close();
});
afterAll(dropSchema);

const command = (id: string): Json => ({ id, type: "host.exec", config: { hostId: HOST, command: id, args: [] } });
/** A step, a judge that asks about what it printed, and a step after that. */
const flow = (extra: Json = {}): Json => engineFlow(
  [command("read"), { id: "judge", type: "agent.judge", config: { hostId: HOST, prompt: "Is {{ nodes.read.output.stdout }} ready?", choices: [{ id: "ready", description: "Go on" }, { id: "hold", description: "Stop" }] } }, command("go")],
  [["start", "read"], ["read", "judge"], ["judge", "go", "ready"]], extra,
);
const given: NodeRunInput["given"] = [{ nodeId: "read", output: { stdout: "x" } }];
const saved = async (h: EngineHarness, raw: Json = flow()): Promise<string> => (await h.service.create(ORG, OWNER, raw)).id;
const runNode = (h: EngineHarness, workflowId: string, input: Partial<NodeRunInput>): Promise<RunView> => h.service.runNode(ORG, workflowId, PERSON, { nodeId: "judge", ...input }, { hostPaths: true, readKey: false }).then(({ run }) => run);
const commands = (h: EngineHarness): string[] => h.execs.map((one) => one.command);

describe("a judge run by itself leaves alone", () => {
  it("[TC-PDAUTO-261] those who get notices: nobody is told when no answer came and a person has to look", async () => {
    const h = await harness();
    const told: string[] = [];
    h.engine.setPorts({ events: new Proxy({}, { get: (_target, name) => (_run: unknown, what: unknown) => { told.push(typeof what === "string" ? `${String(name)} ${what}` : String(name)); } }) as never });
    const id = await saved(h);
    /** Past every time limit, with no word from the host. */
    const silence = async (): Promise<void> => {
      h.clock.now += 10 * 60_000;
      await h.engine.sweep();
      await h.drain();
    };
    const run = await runNode(h, id, { given });
    await h.drain();
    await silence();
    expect(await h.run(run.id)).toMatchObject({ status: "needs-attention", code: "EXEC_UNCONFIRMED" });
    expect(told).toEqual([]);
    // It is on record all the same, and the same silence in a run of the workflow is told.
    expect(h.audits.map((entry) => entry.action)).toContain("workflow.run.needs-attention");
    const whole = await h.service.runManual(ORG, id, OWNER, {});
    await h.drain();
    await silence();
    expect((await h.run(whole.id)).status).toBe("needs-attention");
    expect(told).toEqual(["run running", "run needs-attention"]);
  });

  it("[TC-PDAUTO-262] a step whose value was put in cannot be tried again, and its command is not sent", async () => {
    const h = await harness();
    const id = await saved(h);
    // A past run whose first step failed: its printed half is what the judge is asked about.
    const past = await h.service.runManual(ORG, id, OWNER, {});
    await h.drain();
    await h.answerExec(0, { exitCode: 2, stdout: "half a plan" });
    expect((await h.run(past.id)).status).toBe("failed");
    const run = await runNode(h, id, { fromRunId: past.id });
    await h.drain();
    expect(h.execs[1]?.stdin).toContain("Is half a plan ready?");
    await h.answerExec(1, { stdout: "no json" });
    const { status, revision } = await h.run(run.id);
    const steps = await h.steps(run.id);
    expect([status, steps.get("judge")?.status, steps.get("read")?.status]).toEqual(["failed", "failed", "failed"]);
    await expect(h.service.retryStep(ORG, run.id, String(steps.get("read")?.id), PERSON, revision)).rejects.toMatchObject({ code: "STEP_NOT_RETRYABLE", statusCode: 409 });
    await h.drain();
    expect(commands(h)).toEqual(["read", CLI]);
    expect(await h.run(run.id)).toMatchObject({ status: "failed", revision });
    // The node itself can be, on the same value; in the past run the step that failed can be as well.
    await h.service.retryStep(ORG, run.id, String(steps.get("judge")?.id), PERSON, revision);
    await h.drain();
    expect(h.execs[2]?.stdin).toBe(h.execs[1]?.stdin);
    await h.service.retryStep(ORG, past.id, String((await h.steps(past.id)).get("read")?.id), OWNER, (await h.run(past.id)).revision);
    await h.drain();
    expect(commands(h)).toEqual(["read", CLI, CLI, "read"]);
  });

  it("[TC-PDFLOW-868] a schedule in a lock group: it starts on time while the node run is still in line", async () => {
    for (const mode of ["exclusive", "shared"]) {
      const h = await harness();
      const scheduled = flow({ concurrency: { group: "release", mode } });
      (scheduled.nodes as Json[])[0] = { id: "start", type: "trigger.schedule", config: { cron: "* * * * *" }, position: { x: 0, y: 0 } };
      const id = await saved(h, scheduled);
      const run = await runNode(h, id, { given });
      expect((await h.run(run.id)).status).toBe("queued");
      await h.engine.start({ workflowId: id, scheduled: true });
      await h.drain();
      expect((await h.service.listRuns(ORG, { workflowId: id })).map((one) => [one.trigger, one.status]).sort()).toEqual([["manual", "running"], ["schedule", "running"]]);
      expect(commands(h).sort()).toEqual([CLI, "read"]);
    }
  });
});
