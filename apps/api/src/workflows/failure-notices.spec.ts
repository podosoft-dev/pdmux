import { afterEach, describe, expect, it } from "bun:test";

import type { PdmuxNotice } from "../notifications/pdmux-notices";
import { WorkflowNotices } from "../notifications/workflow-notices";
import { cleanEngineRuns, engineRun, flow, HOST, type EngineRun, type Json } from "./engine-run.fixture";
import { Workflow, WorkflowStep } from "./workflow.entity";

/** Who is told when a step fails: nobody when the workflow goes on from it, the run's people when it does not. */
afterEach(cleanEngineRuns);

const command = (id: string, extra: Json = {}): Json => ({ id, type: "host.exec", config: { hostId: HOST, command: id }, ...extra });

/** An engine whose events become the notices every channel is sent from. `bad` exits 2, every other command 0. */
async function told(): Promise<{ f: EngineRun; events: string[]; messages: string[] }> {
  const f = await engineRun();
  const sent: PdmuxNotice[] = [];
  const notices = new WorkflowNotices({ emit: async (notice) => { sent.push(notice); } }, {
    workflows: f.db.getRepository(Workflow),
    steps: f.db.getRepository(WorkflowStep),
    authority: { ceilingFor: async () => "admin" },
    decide: (step, option, by) => f.engine.decide(step, option, by),
    userName: async () => null,
    now: () => f.clock.now,
  });
  f.engine.setPorts({ notifier: notices, events: notices });
  f.answers.set("bad", { exitCode: 2 });
  return {
    f,
    get events() { return sent.map((notice) => notice.event); },
    get messages() { return sent.map((notice) => notice.message); },
  };
}
/** Runs `raw` to its end, with time for the notices, which nothing waits for. */
async function ran(raw: Json): Promise<{ status: string; cleanup: string; code: string | null; events: string[]; messages: string[] }> {
  const t = await told();
  const run = await t.f.start(raw);
  await Bun.sleep(20);
  const { status, cleanupStatus, code } = await t.f.run(run.id);
  return { status, cleanup: cleanupStatus, code, events: t.events, messages: t.messages };
}
const START = "workflow.run.started";
const STEP = "workflow.step.failed";

describe("a failed step the workflow goes on from is not announced", () => {
  it("[TC-PDAUTO-489] says nothing of a failure its own edge, a default edge or onError takes, and the run ends as it does", async () => {
    const ways: Array<[string, Json]> = [
      ["an edge of its own", flow([command("bad"), command("mend")], [["start", "bad"], ["bad", "mend", "failure"]])],
      ["a default edge", flow([command("bad"), command("mend")], [["start", "bad"], ["bad", "mend"]], { defaults: { any: { failure: "mend" } } })],
      ["onError continue", flow([command("bad", { onError: "continue" }), command("mend")], [["start", "bad"], ["bad", "mend"]])],
    ];
    for (const [way, raw] of ways) {
      const one = await ran(raw);
      expect({ way, status: one.status, events: one.events }).toEqual({ way, status: "succeeded", events: [START, "workflow.run.succeeded"] });
    }
  });

  it("[TC-PDAUTO-489] says which step failed, and that the run did, when nothing takes the failure", async () => {
    const one = await ran(flow([command("bad"), command("next")], [["start", "bad"], ["bad", "next"]]));
    expect(one).toMatchObject({ status: "failed", code: "EXIT_NONZERO", events: [START, STEP, "workflow.run.failed"] });
    expect(one.messages[1]).toContain("EXIT_NONZERO");
  });

  it("[TC-PDAUTO-489] tells of the step that fails after a taken failure, not of the taken one", async () => {
    const t = await told();
    t.f.answers.set("mend", { exitCode: 3 });
    const run = await t.f.start(flow([command("bad"), command("mend")], [["start", "bad"], ["bad", "mend", "failure"]]));
    await Bun.sleep(20);
    expect((await t.f.run(run.id)).status).toBe("failed");
    expect(t.events).toEqual([START, STEP, "workflow.run.failed"]);
    expect(t.messages[1]).toContain("mend");
    expect(t.messages[1]).not.toContain("bad");
  });

  it("[TC-PDAUTO-489] asks a repeat group's edge for a step inside it, and tells of the step when the group has none", async () => {
    const group = (edges: Array<[string, string, string?]>): Json =>
      flow([command("first"), { id: "loop", type: "repeat", config: { max: 2 } }, command("bad", { group: "loop" }), command("mend")], [["start", "first"], ["first", "loop"], ["loop", "mend", "done"], ...edges]);
    expect(await ran(group([["loop", "mend", "failure"]]))).toMatchObject({ status: "succeeded", events: [START, "workflow.run.succeeded"] });
    expect(await ran(group([]))).toMatchObject({ status: "failed", events: [START, STEP, "workflow.run.failed"] });
  });

  it("[TC-PDAUTO-489] tells of the last pass's failure when it asks for a pass that is not there and no edge says so", async () => {
    const group = (edges: Array<[string, string, string?]>): Json =>
      flow([command("first"), { id: "loop", type: "repeat", config: { max: 3 } }, command("bad", { group: "loop" }), command("mend")], [["start", "first"], ["first", "loop"], ["bad", "loop", "failure"], ["loop", "mend", "done"], ...edges]);
    // Two failures were tried again; the third ended the group, and the run goes on as if it had done well.
    const silent = await ran(group([]));
    expect(silent.events.filter((event) => event === STEP)).toHaveLength(1);
    expect((await ran(group([["loop", "mend", "exhausted"]]))).events).toEqual([START, "workflow.run.succeeded"]);
  });

  it("[TC-PDAUTO-489] tells of a failed clean-up step, whose end nobody is told of, unless the clean-up takes it", async () => {
    const cleanup = (edges: Array<[string, string, string?]>): Json =>
      flow([command("stop"), { id: "clean", type: "cleanup.start" }, command("bad"), command("mend")], [["start", "stop"], ["clean", "bad"], ...edges]);
    const run = async (raw: Json): Promise<{ events: string[]; cleanup: string }> => {
      const t = await told();
      t.f.answers.set("stop", { exitCode: 9 });
      const { id } = await t.f.start(raw);
      await Bun.sleep(20);
      return { events: t.events, cleanup: (await t.f.run(id)).cleanupStatus };
    };
    expect(await run(cleanup([["bad", "mend"]]))).toEqual({ cleanup: "failed", events: [START, STEP, "workflow.run.failed", STEP] });
    expect(await run(cleanup([["bad", "mend", "failure"]]))).toEqual({ cleanup: "succeeded", events: [START, STEP, "workflow.run.failed"] });
  });
});
