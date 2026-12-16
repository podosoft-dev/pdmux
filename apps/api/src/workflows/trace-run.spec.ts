/** A trace beside the run it stands for: the same definition and inputs, through the engine, end the same way at the same steps. */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { cleanEngineRuns, engineRun, flow, HOST, ORG, OWNER, type EngineRun, type Json } from "./engine-run.fixture";
import type { TraceView } from "./workflows.service";

// One engine for the file: nothing here changes what its hosts answer.
let e: EngineRun;
beforeAll(async () => {
  e = await engineRun();
});
afterAll(cleanEngineRuns);

const READER = { hostPaths: true, readKey: false };
const exec = (id: string, args: string[] = [], extra: Json = {}): Json => ({ id, type: "host.exec", ...extra, config: { hostId: HOST, command: id, args } });

interface Both {
  trace: TraceView;
  /** How each ended, and the steps that settled in it: `node:status`, sorted. A step the run's end cut short did not settle. */
  traced: [string, string[]];
  ran: [string, string[]];
  /** What the run's step left. */
  output(nodeId: string): Record<string, unknown> | undefined;
}

async function both(raw: Json, inputs: Json = {}, evaluatePatterns = false): Promise<Both> {
  const { id } = await e.service.create(ORG, OWNER, raw);
  const trace = await e.service.trace(ORG, id, { inputs, evaluatePatterns }, READER);
  const started = await e.service.runManual(ORG, id, OWNER, inputs);
  await e.settle();
  const steps = await e.steps(started.id);
  const groups = new Set((raw.nodes as Json[]).filter((node) => node.type === "repeat").map((node) => node.id));
  // A group's own row is not a step that sends anything, and one that was cut short is `cancelled` in the run only.
  const settled = (rows: Array<{ nodeId: string; status: string }>): string[] => rows.filter((row) => !groups.has(row.nodeId) && row.status !== "cancelled").map((row) => `${row.nodeId}:${row.status}`).sort();
  return {
    trace,
    traced: [trace.end.kind, settled(trace.visits)],
    ran: [(await e.run(started.id)).status, settled([...steps.values()])],
    output: (nodeId) => steps.get(nodeId)?.output ?? undefined,
  };
}
const visitOf = (trace: TraceView, nodeId: string): TraceView["visits"][number] | undefined => trace.visits.find((item) => item.nodeId === nodeId);

describe("[TC-PDAUTO-254] a hand-over inside a repeat group", () => {
  const group = { group: "loop" };
  const over: Json = { id: "over", type: "handoff", ...group, config: { message: "Yours" } };

  it("[TC-PDAUTO-254] ends the trace there, and nothing after the group is shown as sent", async () => {
    const { trace, traced, ran, output } = await both(flow(
      [{ id: "loop", type: "repeat", config: { max: 3 } }, exec("check", [], group), over, exec("deploy")],
      [["start", "loop"], ["check", "over"], ["loop", "deploy"]],
    ));
    expect(ran).toEqual(["handed-over", ["check:succeeded", "over:succeeded", "start:succeeded"]]);
    expect(traced).toEqual(ran);
    expect(trace.end).toMatchObject({ kind: "handed-over", nodeId: "over" });
    expect(trace.followed.nodes).not.toContain("deploy");
    // How the group ended is not known: it did not, so no way out of it is followed.
    expect(visitOf(trace, "loop")).toMatchObject({ branch: null, edges: [], output: { pass: 1, max: 3 } });
    expect(visitOf(trace, "over")?.output).toEqual(output("over"));
  });

  it("[TC-PDAUTO-254] whichever way out of the group the next step hangs on", async () => {
    for (const edges of [[["loop", "deploy", "exhausted"]], [["loop", "deploy", "failure"]], [["loop", "deploy"], ["deploy", "last"]]] as Array<Array<[string, string, string?]>>) {
      const nodes = [{ id: "loop", type: "repeat", config: { max: 2 } }, over, exec("deploy"), ...(edges.length > 1 ? [exec("last")] : [])];
      const { traced, ran } = await both(flow(nodes, [["start", "loop"], ...edges]));
      expect(traced).toEqual(ran);
      expect(ran).toEqual(["handed-over", ["over:succeeded", "start:succeeded"]]);
    }
  });
});

describe("[TC-PDAUTO-255] what reads the output of a step the trace itself failed", () => {
  const input = { inputs: [{ key: "key", label: "Key", type: "string" }] };
  const SAID = "{{ nodes.first.output.stdout }}";

  it("[TC-PDAUTO-255] fails as it does in the run: the step sent nothing, so there is no output", async () => {
    const { trace, traced, ran } = await both(flow(
      [exec("first", ["{{ inputs.key }}"]), exec("second", [SAID]), exec("third")],
      [["start", "first"], ["first", "second", "failure"], ["second", "third"]],
      input,
    ));
    expect(ran).toEqual(["failed", ["first:failed", "second:failed", "start:succeeded"]]);
    expect(traced).toEqual(ran);
    expect(trace.end).toMatchObject({ kind: "failed", nodeId: "second", code: "TEMPLATE_MISSING" });
    expect(trace.unfilled).toMatchObject([{ nodeId: "first", fails: true }, { nodeId: "second", expression: SAID, fails: true }]);
  });

  it("[TC-PDAUTO-255] is absent for a condition, and a mark in a text a person reads", async () => {
    const { trace, traced, ran } = await both(flow(
      [exec("first", ["{{ inputs.key }}"]), { id: "there", type: "condition", config: { left: SAID, op: "exists" } }, { id: "tell", type: "notify", config: { title: "Ended", message: `It said: ${SAID}` } }, exec("yes")],
      [["start", "first"], ["first", "there", "failure"], ["there", "yes", "true"], ["there", "tell", "false"]],
      input,
    ));
    // Nobody here has a channel, so the run skips the notice; a trace shows it as it would go out.
    expect(ran).toEqual(["succeeded", ["first:failed", "start:succeeded", "tell:skipped", "there:succeeded"]]);
    expect(traced).toEqual(["succeeded", ["first:failed", "start:succeeded", "tell:succeeded", "there:succeeded"]]);
    expect(visitOf(trace, "there")).toMatchObject({ branch: "false", unfilled: [] });
    expect(visitOf(trace, "tell")?.unfilled).toMatchObject([{ expression: SAID, fails: false, marked: true }]);
  });

  it("[TC-PDAUTO-255] fails the same after a pattern condition the trace worked out and failed", async () => {
    const { trace, traced, ran } = await both(flow(
      [{ id: "first", type: "condition", config: { left: "{{ inputs.key }}", op: "matches", right: "^KAN-" } }, exec("second", ["{{ nodes.first.output.result }}"])],
      [["start", "first"], ["first", "second", "failure"]],
      input,
    ), {}, true);
    expect(ran).toEqual(["failed", ["first:failed", "second:failed", "start:succeeded"]]);
    expect(traced).toEqual(ran);
    expect(visitOf(trace, "second")).toMatchObject({ code: "TEMPLATE_MISSING", unfilled: [{ fails: true }] });
  });

  it("[TC-PDAUTO-255] is there again once a later pass has run the step: only its last time counts", async () => {
    // In the first pass `later` has not run, so `first` fails; in the second it has.
    const group = { group: "loop" };
    const { trace, traced, ran } = await both(flow(
      [{ id: "loop", type: "repeat", config: { max: 2 } }, exec("first", ["{{ nodes.later.output.stdout }}"], group), exec("later", [], group), exec("after", [SAID])],
      [["start", "loop"], ["first", "later", "failure"], ["later", "loop"], ["loop", "after"]],
    ));
    expect(trace.visits.filter((item) => item.nodeId === "first").map((item) => item.status)).toEqual(["failed", "succeeded"]);
    expect([traced[0], ran[0]]).toEqual(["succeeded", "succeeded"]);
    expect(visitOf(trace, "after")).toMatchObject({ status: "succeeded", unfilled: [{ expression: SAID, fails: false }] });
  });

  it("[TC-PDAUTO-255] stays not given after a failure somebody told the trace of", async () => {
    const raw = flow([exec("first"), exec("second", [SAID])], [["start", "first"], ["first", "second", "failure"]]);
    const { id } = await e.service.create(ORG, OWNER, raw);
    const trace = await e.service.trace(ORG, id, { inputs: {}, given: [{ nodeId: "first", branch: "failure" }] }, READER);
    expect(trace.end.kind).toBe("succeeded");
    expect(visitOf(trace, "second")?.unfilled).toMatchObject([{ fails: false }]);
  });
});
