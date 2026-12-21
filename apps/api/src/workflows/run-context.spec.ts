import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { engineFlow, engineHarness, HOST, type EngineHarness } from "./engine.fixture";

const COMMAND = { hostId: HOST, command: "deploy" };
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// One engine per test: a command nobody answers holds one of the host's few places.
let h: EngineHarness;
beforeEach(async () => { h = await engineHarness(); });
afterEach(() => h.close());

describe("a command knows its run by its arguments", () => {
  it("[TC-PDFLOW-986] {{ run.id }} in an argument is the id of the run that sends it", async () => {
    const flow = engineFlow([{ id: "label", type: "host.exec", config: { ...COMMAND, args: ["--run", "{{ run.id }}"] } }], [["start", "label"]]);
    const first = await h.start(flow);
    const second = await h.start({ ...flow, name: "Another" });
    expect(first.runId).toMatch(GUID);
    expect(h.execs.map((exec) => exec.args)).toEqual([["--run", first.runId], ["--run", second.runId]]);
  });

  it("[TC-PDFLOW-987] {{ run.workflowId }} is the workflow's, and a clean-up reads the same values", async () => {
    const args = ["{{ run.workflowId }}", "{{ run.id }}"];
    const { runId, workflowId } = await h.start(engineFlow(
      [
        { id: "build", type: "host.exec", config: { ...COMMAND, args } },
        { id: "clean", type: "cleanup.start", config: {} },
        { id: "reset", type: "host.exec", config: { ...COMMAND, args } },
      ],
      [["start", "build"], ["clean", "reset"]],
    ));
    await h.answerExec(0, { exitCode: 1 });
    expect(h.execs.map((exec) => [exec.context?.nodeId, exec.args])).toEqual([["build", [workflowId, runId]], ["reset", [workflowId, runId]]]);
  });

  it("[TC-PDFLOW-988] {{ run.dryRun }} is true in a dry run and false in any other", async () => {
    const flow = engineFlow([{ id: "try", type: "host.exec", config: { ...COMMAND, args: ["--dry-run={{ run.dryRun }}"] } }], [["start", "try"]]);
    await h.start(flow, { dryRun: true });
    await h.start(flow);
    expect(h.execs.map((exec) => exec.args)).toEqual([["--dry-run=true"], ["--dry-run=false"]]);
  });

  it("[TC-PDFLOW-989] every pass of a repeat group reads the same values", async () => {
    const { runId } = await h.start(engineFlow(
      [
        { id: "tries", type: "repeat", config: { max: 3 } },
        { id: "cmd", type: "host.exec", group: "tries", config: { ...COMMAND, args: ["{{ run.id }}", "{{ repeat.tries.pass }}"] } },
        { id: "check", type: "condition", group: "tries", config: { left: "{{ nodes.cmd.output.stdout }}", op: "eq", right: "more" } },
      ],
      [["start", "tries"], ["cmd", "check"], ["check", "tries", "true"]],
    ));
    await h.answerExec(0, { stdout: "more" });
    await h.answerExec(1, { stdout: "enough" });
    expect(h.execs.map((exec) => exec.args)).toEqual([[runId, "1"], [runId, "2"]]);
    expect(h.execs.map((exec) => exec.context)).toEqual([expect.objectContaining({ runId, nodeId: "cmd" }), expect.objectContaining({ runId, nodeId: "cmd" })]);
  });
});

describe("a command knows its run by its environment", () => {
  it("[TC-PDFLOW-992] the host is told the run, the workflow and the step, whatever the arguments say", async () => {
    const { runId, workflowId } = await h.start(engineFlow([{ id: "lock", type: "host.exec", config: COMMAND }], [["start", "lock"]]));
    expect(h.execs).toHaveLength(1);
    expect(h.execs[0]?.context).toEqual({ runId, workflowId, nodeId: "lock", attempt: 1, cause: "first" });
  });

  it("[TC-PDFLOW-993] and so is the CLI of an agent.judge", async () => {
    const { runId, workflowId } = await h.start(engineFlow(
      [{ id: "judge", type: "agent.judge", config: { hostId: HOST, prompt: "Is it ready?", choices: [{ id: "yes", description: "It is ready" }, { id: "no", description: "It is not" }] } }],
      [["start", "judge"]],
    ));
    expect(h.execs).toHaveLength(1);
    expect(h.execs[0]?.context).toEqual({ runId, workflowId, nodeId: "judge", attempt: 1, cause: "first" });
  });

  it("[TC-PDFLOW-994] and so is a command of a dry run, which runs it like any other", async () => {
    const { runId, workflowId } = await h.start(engineFlow([{ id: "lock", type: "host.exec", config: COMMAND }], [["start", "lock"]]), { dryRun: true });
    expect(h.execs[0]?.context).toEqual({ runId, workflowId, nodeId: "lock", attempt: 1, cause: "first" });
  });
});
