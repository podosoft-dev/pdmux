import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { parseWorkflow, traceWorkflow } from "@pdmux/core";
import type { ExecResult } from "@pdmux/protocol";

import { cleanEngineRuns, engineRun, flow, HOST, ORG, OWNER, type EngineRun, type Json } from "./engine-run.fixture";
import { OWNER_RUN_CAP } from "./workflow-engine";
import { WorkflowRun, WorkflowStep } from "./workflow.entity";

/**
 * A clean-up that also runs after a run was handed over to a person, on the real engine and service: only where its `when`
 * names that end, once, after the sessions went back, and with how the run ended for its steps to read.
 */

setDefaultTimeout(20_000);
afterEach(cleanEngineRuns);

const ALL = ["failed", "cancelled", "handed-over"];
const TOLD = "Look at the branch {{ nodes.look.output.stdout }} and finish it by hand";

/** A command in a picked session, then a hand-over; what the run leaves is taken away by a command on the pick's host. */
function handedOver(when: unknown, extra: Json = {}, message = TOLD): Json {
  return flow(
    [
      { id: "pick", type: "session.pick", config: { want: "shell" } },
      { id: "look", type: "host.exec", config: { session: "pick", command: "look" } },
      { id: "person", type: "handoff", config: { message } },
      { id: "after", type: "cleanup.start", config: when === undefined ? {} : { when } },
      { id: "tidy", type: "host.exec", config: { session: "pick", command: "tidy", args: ["{{ end.status }}", "[{{ end.code }}]", "{{ end.nodeId }}", "{{ end.message }}"] } },
    ],
    [["start", "pick"], ["pick", "look"], ["look", "person"], ["after", "tidy"]],
    extra,
  );
}

/** Every command that ran: its name, and whether the run still held a session then. */
async function watched(extra: { hold?: string } = {}): Promise<{ h: EngineRun; ran: Array<{ command: string; args: readonly string[]; held: number }>; release: () => void }> {
  const ran: Array<{ command: string; args: readonly string[]; held: number }> = [];
  let release = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const h: EngineRun = await engineRun({
    exec: {
      run: async (_organizationId, _hostId, input) => {
        ran.push({ command: input.command, args: input.args ?? [], held: h.leases.size });
        if (input.command === extra.hold) await gate;
        return { commandId: "c", exitCode: 0, stdout: input.command === "look" ? "fix/7" : "", stderr: "", truncated: false, timedOut: false, code: null, message: "" } as unknown as ExecResult;
      },
    },
  });
  return { h, ran, release };
}

/** Starts a workflow whose clean-up then stays at its command until `release`. */
async function whileItRuns(extra: Json = {}): Promise<{ h: EngineRun; run: WorkflowRun; ran: Array<{ command: string; args: readonly string[] }>; release: () => Promise<void> }> {
  const { h, ran, release } = await watched({ hold: "tidy" });
  h.held = true;
  const started = await h.start(handedOver(ALL, extra));
  for (let tries = 0; tries < 200 && !ran.some((one) => one.command === "tidy"); tries++) {
    await Bun.sleep(2);
    await h.settle();
  }
  expect(await h.run(started.id)).toMatchObject({ status: "handed-over", cleanupStatus: "running" });
  return {
    h, ran, run: await h.run(started.id),
    release: async () => {
      release();
      h.held = false;
      await h.settle();
    },
  };
}

describe("[TC-PDAUTO-645] a clean-up after a hand-over", () => {
  it("runs once where `when` names it, after the session went back, and sends nothing into it", async () => {
    const { h, ran } = await watched();
    const run = await h.start(handedOver(ALL));
    expect(ran.map(({ command, held }) => [command, held])).toEqual([["look", 1], ["tidy", 0]]);
    expect([run.status, run.code, run.message, run.cleanupStatus]).toEqual(["handed-over", null, null, "succeeded"]);
    // Nothing of any kind went to a session: no prompt, no key, no interrupt.
    expect(h.out.filter((one) => one.kind === "dispatch")).toEqual([]);
    await h.sweep();
    await h.settle();
    expect(ran).toHaveLength(2);
  });

  it("every `when` runs after the ends it names and no other, in the old words as before", async () => {
    const named: Array<[unknown, string[]]> = [
      [undefined, ["failed", "cancelled"]], ["both", ["failed", "cancelled"]], ["failed", ["failed"]], ["cancelled", ["cancelled"]],
      ["handed-over", ["handed-over"]], [["handed-over"], ["handed-over"]], [["failed", "handed-over"], ["failed", "handed-over"]], [["cancelled", "failed"], ["failed", "cancelled"]], [ALL, ALL],
    ];
    for (const [when, expected] of named) {
      const after: string[] = [];
      for (const end of ALL) {
        const { h, ran } = await watched(end === "cancelled" ? { hold: "look" } : {});
        if (end === "cancelled") h.held = true;
        const raw = handedOver(when);
        if (end === "failed") (raw.nodes as Json[]).push({ id: "no", type: "host.exec", position: { x: 0, y: 0 }, config: { hostId: HOST, command: "no", args: ["{{ inputs.none }}"] } });
        // A step whose template has no value fails before its command is sent.
        if (end === "failed") Object.assign(raw, { inputs: [{ key: "none", label: "None", type: "text", required: false }], edges: [...(raw.edges as Json[]).filter((edge) => edge.to !== "person"), { id: "bad", from: "look", to: "no", when: "success" }, { id: "worse", from: "no", to: "person", when: "success" }] });
        const run = await h.start(raw);
        if (end === "cancelled") {
          await h.engine.cancel(await h.run(run.id), OWNER, (await h.run(run.id)).revision);
          h.held = false;
          await h.settle();
        }
        const ended = await h.run(run.id);
        expect(ended.status as string).toBe(end);
        if (ran.some((one) => one.command === "tidy")) after.push(end);
        expect({ when, end, cleanup: ended.cleanupStatus }).toEqual({ when, end, cleanup: expected.includes(end) ? "succeeded" : "none" });
      }
      expect({ when, after }).toEqual({ when, after: ALL.filter((end) => expected.includes(end)) });
    }
  });

  it("holds the run's place and its lock group until it has ended", async () => {
    const { h, run, release } = await whileItRuns({ concurrency: { maxRuns: 1, group: "release", mode: "exclusive" } });
    const next = await h.service.runManual(ORG, run.workflowId, OWNER, {}, {});
    await h.settle();
    expect((await h.run(next.id)).status).toBe("queued");
    expect((await h.service.lockGroups(ORG)).map((group) => [group.name, group.holders.map((holder) => holder.runId)])).toEqual([["release", [run.id]]]);
    await release();
    expect((await h.run(run.id)).cleanupStatus).toBe("succeeded");
    expect(["running", "handed-over"]).toContain((await h.run(next.id)).status);
  });

  it("counts among the five runs a person has going", async () => {
    const { h, run, ran, release } = await whileItRuns();
    const more: string[] = [];
    for (let started = 1; started <= OWNER_RUN_CAP; started++) more.push((await h.service.runManual(ORG, run.workflowId, OWNER, {}, {})).id);
    await h.settle();
    // The one being cleaned up after is one of the five, so the last of the five others waits.
    const last = more.at(-1) ?? "";
    expect([await h.db.getRepository(WorkflowRun).countBy({ status: "queued" }), (await h.run(last)).status]).toEqual([1, "queued"]);
    await release();
    expect((await h.run(last)).status).not.toBe("queued");
    expect(ran.length).toBeGreaterThan(2);
  });

  it("the run is not continued while it runs, nor tried again at all; a person may stop it", async () => {
    const { h, run, ran, release } = await whileItRuns();
    await expect(h.engine.continuePreview(run, "look")).rejects.toMatchObject({ code: "CLEANUP_RUNNING" });
    const look = (await h.steps(run.id)).get("look");
    if (!look) throw new Error("no step");
    await expect(h.engine.retryStep(run, look, run.revision, OWNER)).rejects.toMatchObject({ code: "RUN_HANDED_OVER" });

    const stopped = await h.engine.stopCleanup(run);
    expect([stopped.status, stopped.cleanupStatus, (await h.steps(run.id)).get("tidy")?.code]).toEqual(["handed-over", "cancelled", "CLEANUP_STOPPED"]);
    await release();
    expect((await h.run(run.id)).cleanupStatus).toBe("cancelled");
    // Once it is over the run can be continued, as one without a clean-up.
    expect((await h.engine.continuePreview(await h.run(run.id), "look")).nodeId).toBe("look");
    expect(ran.filter((one) => one.command === "tidy")).toHaveLength(1);
  });

  it("goes on after a restart that lost its first step, and still reads what the person was told", async () => {
    const { h, run, ran, release } = await whileItRuns();
    // A server that stopped between ending the run and writing the clean-up's entry leaves the mark and no step.
    await h.db.getRepository(WorkflowStep).delete({ runId: run.id, cleanup: true });
    h.restart();
    await release();
    h.clock.now += 10 * 60_000;
    await h.db.getRepository(WorkflowRun).update({ id: run.id }, { cleanupDeadlineAt: new Date(h.clock.now + 60_000) });
    await h.sweep();
    await h.settle();
    expect((await h.run(run.id)).cleanupStatus).toBe("succeeded");
    expect(ran.at(-1)).toMatchObject({ command: "tidy", args: ["handed-over", "[]", "person", "Look at the branch fix/7 and finish it by hand"] });
  });

  it("runs when the same end switches the workflow off", async () => {
    const { h, ran } = await watched();
    const run = await h.start(handedOver(ALL, { pauseOn: ["handed-over"] }));
    expect([run.status, run.cleanupStatus, ran.map((one) => one.command)]).toEqual(["handed-over", "succeeded", ["look", "tidy"]]);
    expect(await h.service.get(ORG, run.workflowId)).toMatchObject({ enabled: false, paused: { runId: run.id } });
  });
});

describe("[TC-PDAUTO-646] a clean-up reads how the run ended", () => {
  /** What the command of the clean-up is given after each end. */
  async function read(end: "failed" | "cancelled" | "handed-over", dryRun = false): Promise<readonly string[] | undefined> {
    const { h, ran } = await watched(end === "cancelled" ? { hold: "look" } : {});
    if (end === "cancelled") h.held = true;
    const raw = handedOver(ALL);
    const run = await h.start(end === "failed" ? failing(raw) : raw, {}, { dryRun });
    if (end === "cancelled") {
      await h.engine.cancel(await h.run(run.id), OWNER, (await h.run(run.id)).revision);
      h.held = false;
      await h.settle();
    }
    return ran.find((one) => one.command === "tidy")?.args;
  }
  /** The same flow whose command reads an input nobody gave. */
  const failing = (raw: Json): Json => ({
    ...raw,
    inputs: [{ key: "none", label: "None", type: "text", required: false }],
    nodes: (raw.nodes as Json[]).map((node) => (node.id === "look" ? { ...node, config: { session: "pick", command: "look", args: ["{{ inputs.none }}"] } } : node)),
  });

  it("failed, cancelled or handed over, with the text the person was told, in a dry run too", async () => {
    expect(await read("handed-over")).toEqual(["handed-over", "[]", "person", "Look at the branch fix/7 and finish it by hand"]);
    expect(await read("handed-over", true)).toEqual(await read("handed-over"));
    expect(await read("failed")).toEqual(["failed", "[TEMPLATE_MISSING]", "look", expect.stringContaining("look: ")]);
    expect(await read("cancelled")).toEqual(["cancelled", "[CANCELLED]", "", expect.any(String)]);
  });

  it("has all of a long text, which a failure's message is cut", async () => {
    const long = `${"Finish it by hand. ".repeat(60)}🚀`;
    const { h, ran } = await watched();
    await h.start(handedOver(ALL, {}, long));
    expect(ran.at(-1)?.args.at(-1)).toBe(long);
  });

  it("a trace of the same run shows its steps the same values", async () => {
    const { h, ran } = await watched();
    const raw = handedOver(ALL);
    const run = await h.start(raw);
    const parsed = parseWorkflow(raw);
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
    const steps = await h.steps(run.id);
    const given = ["pick", "look"].map((nodeId) => ({ nodeId, branch: "success", output: steps.get(nodeId)?.output ?? {} }));
    const traced = traceWorkflow({ definition: parsed.definition, given });
    expect([traced.end.kind, traced.end.nodeId, traced.cleanup]).toEqual(["handed-over", "person", "ran"]);
    const tidy = traced.visits.filter((visit) => visit.nodeId === "tidy");
    expect(tidy).toHaveLength(1);
    expect(tidy[0]?.unfilled).toEqual([]);
    const args = ran.at(-1)?.args ?? [];
    expect(tidy[0]?.inputs.filter((input) => input.field.startsWith("args")).map((input) => input.value)).toEqual([...args]);
    // Without the end in `when` the trace ends where the run does.
    const plain = parseWorkflow(handedOver("both"));
    if (!plain.ok) throw new Error("refused");
    expect(traceWorkflow({ definition: plain.definition, given })).toMatchObject({ cleanup: "none", end: { kind: "handed-over" } });
  });
});
