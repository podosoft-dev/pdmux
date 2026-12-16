import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import type { AiProgramSpec } from "@pdmux/core";

import { closeDatabase, ORG, OWNER, stopFlow, stopHarness, type HarnessOptions, type StopHarness } from "./agent-stop.fixture";

setDefaultTimeout(20_000);

afterAll(closeDatabase);

const harness = (options: HarnessOptions = {}): Promise<StopHarness> => stopHarness(options);

/** The flow up to its stop step, which then first looks at a session that is `state`. */
async function atStop(h: StopHarness, state: string, config: Record<string, unknown> = {}, extra: Parameters<typeof stopFlow>[1] & { dryRun?: boolean } = {}): Promise<string> {
  const { dryRun, ...flow } = extra;
  const runId = await h.start(stopFlow(config, flow), dryRun ? { dryRun } : {});
  h.cli.state = state;
  await h.report(1_000);
  return runId;
}

const actions = (h: StopHarness): string[] => h.submits.map((sent) => sent.action);

describe("agent.stop ends the CLI and says so only when the shell is back", () => {
  it("[TC-PDFLOW-963] sends the program's exit command and succeeds only on the report that the session is at its shell", async () => {
    const h = await harness();
    const runId = await atStop(h, "idle");
    expect(h.submits).toMatchObject([{ action: "send", request: { text: "/exit", submit: true } }]);
    await h.agent();
    // The text went in, and the agent said so: that alone is not an end.
    expect((await h.step(runId)).status).toBe("waiting");
    await h.report();
    const step = await h.step(runId);
    expect(step).toMatchObject({ status: "succeeded", output: { program: "claude", alreadyStopped: false, interrupted: false, sessionKey: "$1" } });
    expect(step.output?.waitedMs).toBeGreaterThanOrEqual(2_000);
    expect(step.output).not.toHaveProperty("phase");
    expect((await h.run(runId)).status).toBe("succeeded");
    expect(h.typed).toEqual(["/exit"]);
  });

  it("[TC-PDFLOW-963] needs no further report when the agent itself saw the shell after its Enter", async () => {
    const h = await harness();
    h.cli.onExit = "ends-at-once";
    const runId = await atStop(h, "idle");
    await h.agent();
    expect(await h.step(runId)).toMatchObject({ status: "succeeded", output: { alreadyStopped: false } });
  });

  it("[TC-PDFLOW-963] a wait after it says at once that no CLI is there, instead of waiting for one", async () => {
    const h = await harness();
    const definition = stopFlow() as { nodes: unknown[]; edges: unknown[] };
    definition.nodes.push({ id: "wait", type: "agent.wait", config: {}, position: { x: 0, y: 0 } });
    definition.edges.push({ id: "w", from: "stop", to: "wait", when: "success" });
    const runId = await h.start(definition);
    await h.report(1_000);
    await h.agent();
    await h.report();
    expect((await h.step(runId)).status).toBe("succeeded");
    expect(await h.step(runId, "wait")).toMatchObject({ status: "failed", code: "AGENT_EXITED" });
  });

  it("[TC-PDFLOW-964] a session already at its shell succeeds with nothing typed, and says so", async () => {
    const h = await harness();
    const runId = await atStop(h, "shell");
    expect(await h.step(runId)).toMatchObject({ status: "succeeded", output: { alreadyStopped: true, interrupted: false, sentAt: null } });
    expect(h.submits).toEqual([]);
  });

  it("[TC-PDFLOW-972] a report of the shell from before the run's last request is not an end", async () => {
    const h = await harness();
    h.cli.state = "shell";
    await h.report(0);
    // The CLI starts in the picked shell; the last report is still the shell's when the stop first looks.
    const runId = await h.start(stopFlow({}, { want: "shell", before: [{ id: "cli", type: "agent.start", config: { program: "claude" } }] }));
    await h.pass(1_000);
    await h.agent();
    expect(actions(h)).toEqual(["start"]);
    await h.wakeOnOldReport();
    expect((await h.step(runId)).status).toBe("waiting");
    await h.report();
    expect(actions(h)).toEqual(["start", "send"]);
    await h.agent();
    await h.report();
    expect(await h.step(runId)).toMatchObject({ status: "succeeded", output: { alreadyStopped: false } });
  });

  it("[TC-PDFLOW-972] nor is a report from before the exit command", async () => {
    const h = await harness();
    h.cli.onExit = "stays";
    const runId = await atStop(h, "idle");
    // The agent had looked at a shell; the server heard it, and the CLI has been started since.
    h.cli.state = "shell";
    await h.report(100);
    h.cli.state = "idle";
    await h.agent();
    await h.wakeOnOldReport();
    expect((await h.step(runId)).status).toBe("waiting");
  });

  it("[TC-PDFLOW-971] an exit command with no shell within the time limit is not a success", async () => {
    const h = await harness();
    h.cli.onExit = "stays";
    const runId = await atStop(h, "idle");
    await h.agent();
    await h.report(30_000);
    expect((await h.step(runId)).status).toBe("waiting");
    await h.report(31_000);
    expect(await h.step(runId)).toMatchObject({ status: "failed", code: "STOP_UNCONFIRMED", output: { program: "claude" } });
    expect(h.typed).toEqual(["/exit"]);
  });

  it("[TC-PDFLOW-971] a request still in the queue at the time limit is taken back, so nothing is typed later", async () => {
    const h = await harness({ queued: true });
    const runId = await atStop(h, "idle");
    await h.pass(61_000);
    expect(await h.step(runId)).toMatchObject({ status: "failed", code: "STOP_UNCONFIRMED", output: { sentAt: null } });
    // Nothing is left for the agent to take.
    await expect(h.agent()).rejects.toThrow("sent nothing");
    expect(h.typed).toEqual([]);
  });

  it("[TC-PDFLOW-971] the node's own time limit goes first", async () => {
    const h = await harness();
    h.cli.onExit = "stays";
    const runId = await atStop(h, "idle", {}, { stop: { timeoutMs: 5_000 } });
    await h.agent();
    await h.report(6_000);
    expect((await h.step(runId)).code).toBe("STOP_UNCONFIRMED");
  });
});

describe("agent.stop types nothing where its text could be taken for something else", () => {
  it.each([{}, { interrupt: true }])("[TC-PDFLOW-965] an open question gets neither text nor key (%o)", async (config) => {
    const h = await harness();
    const runId = await atStop(h, "waiting", config);
    expect(await h.step(runId)).toMatchObject({ status: "failed", code: "STOP_ASKING" });
    expect(h.submits).toEqual([]);
  });

  it("[TC-PDFLOW-965] a question that opened after the last report is refused by the agent, and the step sees it on the next", async () => {
    const h = await harness();
    const runId = await atStop(h, "idle");
    h.cli.state = "waiting";
    await h.agent();
    expect((await h.step(runId)).status).toBe("waiting");
    // Not sent again on the report that said idle.
    await h.wakeOnOldReport();
    expect(actions(h)).toEqual(["send"]);
    await h.report();
    expect(await h.step(runId)).toMatchObject({ status: "failed", code: "STOP_ASKING" });
    expect(h.typed).toEqual([]);
  });

  it("[TC-PDFLOW-966] a working CLI is waited for, and gets its exit command once it is idle", async () => {
    const h = await harness();
    const runId = await atStop(h, "busy");
    await h.report(20_000);
    expect(h.submits).toEqual([]);
    h.cli.state = "idle";
    await h.report();
    await h.agent();
    await h.report();
    expect((await h.step(runId)).status).toBe("succeeded");
  });

  it("[TC-PDFLOW-966] one still working at the time limit gets nothing", async () => {
    const h = await harness();
    const runId = await atStop(h, "busy");
    await h.report(61_000);
    expect(await h.step(runId)).toMatchObject({ status: "failed", code: "STOP_BUSY", output: { sentAt: null } });
    expect(h.submits).toEqual([]);
  });

  it("[TC-PDFLOW-969] somebody's text in the input box stays there", async () => {
    const h = await harness();
    const runId = await atStop(h, "draft", { interrupt: true });
    expect(await h.step(runId)).toMatchObject({ status: "failed", code: "STOP_DRAFT" });
    expect(h.submits).toEqual([]);
  });

  it("[TC-PDFLOW-970] what the program asks after its exit command is a person's", async () => {
    const h = await harness();
    h.cli.onExit = "asks";
    const runId = await atStop(h, "idle", {}, { stop: { retry: { attempts: 2, delayMs: 1_000 } } });
    await h.agent();
    await h.report();
    await h.pass(10_000);
    expect(await h.step(runId)).toMatchObject({ status: "failed", code: "STOP_ASKED", attempt: 0 });
    expect(actions(h)).toEqual(["send"]);
    expect(h.cli.state).toBe("waiting");
  });

  it("[TC-PDFLOW-975] a program that is not an AI CLI is left alone", async () => {
    const h = await harness();
    h.cli.program = "vim";
    const runId = await atStop(h, "program");
    const step = await h.step(runId);
    expect(step).toMatchObject({ status: "failed", code: "STOP_NOT_AI" });
    expect(step.message).toContain("vim");
    expect(h.submits).toEqual([]);
  });

  it("[TC-PDFLOW-979] nothing is typed while automated input is off", async () => {
    const h = await harness();
    h.cli.state = "idle";
    const runId = await h.start(stopFlow());
    h.flags.automation = false;
    await h.report(1_000);
    expect(await h.step(runId)).toMatchObject({ status: "failed", code: "AUTOMATION_DISABLED" });
    expect(h.submits).toEqual([]);
  });

  it("[TC-PDFLOW-979] nor into a session a person took over", async () => {
    const h = await harness({ intervened: true });
    const runId = await atStop(h, "idle");
    expect(await h.step(runId)).toMatchObject({ status: "failed", code: "LEASE_INTERVENED" });
    expect(h.typed).toEqual([]);
  });
});

describe("agent.stop with interrupt", () => {
  it("[TC-PDFLOW-967] presses the stop key on a turn under way, then sends the exit command", async () => {
    const h = await harness();
    const runId = await atStop(h, "busy", { interrupt: true });
    expect(actions(h)).toEqual(["interrupt"]);
    await h.agent();
    await h.report();
    expect(actions(h)).toEqual(["interrupt", "send"]);
    await h.agent();
    await h.report();
    expect(await h.step(runId)).toMatchObject({ status: "succeeded", output: { interrupted: true, alreadyStopped: false } });
    expect([h.presses, h.typed]).toEqual([1, ["/exit"]]);
  });

  it("[TC-PDAUTO-251] a question that opened after the last report gets no stop key, and the step says that the program asks", async () => {
    const h = await harness();
    const runId = await atStop(h, "busy", { interrupt: true });
    h.cli.state = "waiting";
    await h.agent();
    // Not pressed again on the report that said busy.
    await h.wakeOnOldReport();
    expect(actions(h)).toEqual(["interrupt"]);
    await h.report();
    expect(await h.step(runId)).toMatchObject({ status: "failed", code: "STOP_ASKING", message: expect.stringContaining("asking something"), output: { interrupted: false, sentAt: null } });
    expect([h.presses, h.typed, h.cli.state]).toEqual([0, [], "waiting"]);
  });

  it("[TC-PDAUTO-251] once a person answered that question, the turn gets its key", async () => {
    const h = await harness();
    const runId = await atStop(h, "busy", { interrupt: true });
    h.cli.state = "waiting";
    await h.agent();
    h.cli.state = "busy";
    await h.report();
    await h.agent();
    await h.report();
    await h.agent();
    await h.report();
    expect(await h.step(runId)).toMatchObject({ status: "succeeded", output: { interrupted: true } });
    expect([h.presses, h.typed]).toEqual([1, ["/exit"]]);
  });

  it("[TC-PDFLOW-967] does not call the CLI working by a report from before the key", async () => {
    const h = await harness();
    const runId = await atStop(h, "busy", { interrupt: true });
    await h.agent();
    // The host says nothing more until the time limit.
    await h.pass(61_000);
    expect(await h.step(runId)).toMatchObject({ status: "failed", code: "STOP_UNCONFIRMED", output: { interrupted: true, sentAt: null } });
  });

  it("[TC-PDFLOW-968] presses it once, though the CLI works again after it", async () => {
    const h = await harness();
    const runId = await atStop(h, "busy", { interrupt: true });
    await h.agent();
    h.cli.state = "busy";
    await h.report();
    await h.report(61_000);
    expect(await h.step(runId)).toMatchObject({ status: "failed", code: "STOP_BUSY", output: { interrupted: true } });
    expect([h.presses, h.typed]).toEqual([1, []]);
  });

  it("[TC-PDFLOW-968] a key without effect is not pressed again by the node's retries", async () => {
    const h = await harness();
    h.cli.onInterrupt = "ignores";
    const runId = await atStop(h, "busy", { interrupt: true }, { stop: { retry: { attempts: 3, delayMs: 1_000 } } });
    await h.agent();
    await h.pass(60_000);
    expect(await h.step(runId)).toMatchObject({ status: "failed", code: "INTERRUPT_NO_EFFECT", attempt: 0 });
    expect(h.presses).toBe(1);
  });

  it("[TC-PDFLOW-980] an agent older than the stop key still ends an idle CLI", async () => {
    const h = await harness({ agentVersion: "0.1.46" });
    const runId = await atStop(h, "idle", { interrupt: true });
    await h.agent();
    await h.report();
    expect((await h.step(runId)).status).toBe("succeeded");
  });

  it("[TC-PDFLOW-980] and fails before it presses anything on a working one", async () => {
    const h = await harness({ agentVersion: "0.1.46" });
    const runId = await atStop(h, "busy", { interrupt: true });
    expect(await h.step(runId)).toMatchObject({ status: "failed", code: "AGENT_TOO_OLD" });
    expect(h.submits).toEqual([]);
    const newer = await harness({ agentVersion: "0.1.47" });
    await atStop(newer, "busy", { interrupt: true });
    expect(actions(newer)).toEqual(["interrupt"]);
  });
});

describe("agent.stop knows how to end a program from its definition", () => {
  const spec: AiProgramSpec = {
    id: "mycli", label: "My CLI", command: "mycli", modelArgs: [], effortArgs: [], efforts: [], models: [], acceptEditsArgs: [], bypassArgs: [], processNames: [], listModels: [], paste: false, exitText: ":quit now",
  };

  it("[TC-PDFLOW-973] a program the scope defines is ended with its own command", async () => {
    const h = await harness({ specs: [spec, { ...spec, id: "claude", exitText: "/bye" }] });
    h.cli.profile = "mycli";
    await atStop(h, "idle");
    expect(h.submits).toMatchObject([{ request: { text: ":quit now" } }]);
    const built = await harness({ specs: [{ ...spec, id: "claude", exitText: "/bye" }] });
    await atStop(built, "idle");
    expect(built.submits).toMatchObject([{ request: { text: "/bye" } }]);
  });

  it.each(["idle", "busy"])("[TC-PDFLOW-974] a program with none gets nothing typed or pressed, and the step says what to write (%s)", async (state) => {
    const silent: AiProgramSpec = { ...spec };
    delete silent.exitText;
    const h = await harness({ specs: [silent] });
    h.cli.profile = "mycli";
    const runId = await atStop(h, state, { interrupt: true });
    const step = await h.step(runId);
    expect(step).toMatchObject({ status: "failed", code: "STOP_NO_COMMAND", output: { program: "mycli" } });
    expect(step.message).toContain("exit command");
    expect(h.submits).toEqual([]);
  });
});

describe("agent.stop with the programs that end in their own time", () => {
  it.each([["opencode", "/exit"], ["gemini", "/quit"]])("[TC-PDAUTO-190] %s is ended with %s without a definition", async (profile, command) => {
    const h = await harness();
    h.cli.profile = profile;
    const runId = await atStop(h, "idle");
    expect(h.submits).toMatchObject([{ action: "send", request: { text: command, submit: true } }]);
    await h.agent();
    await h.report();
    expect(await h.step(runId)).toMatchObject({ status: "succeeded", output: { program: profile } });
  });

  // opencode 1.19.6 takes its screen away at once and keeps the terminal for about five seconds:
  // the agent reads no state off it (`unknown`) until the shell is back.
  it("[TC-PDAGENT-460] a CLI that needs seconds to end is waited for, and nothing is typed again", async () => {
    const h = await harness();
    Object.assign(h.cli, { profile: "opencode", onExit: "stays" });
    const runId = await atStop(h, "idle");
    await h.agent();
    for (const state of ["unknown", "unknown", "unknown"]) {
      h.cli.state = state;
      await h.report();
      expect((await h.step(runId)).status).toBe("waiting");
    }
    h.cli.state = "shell";
    await h.report();
    expect(await h.step(runId)).toMatchObject({ status: "succeeded", output: { program: "opencode", alreadyStopped: false } });
    expect(h.typed).toEqual(["/exit"]);
  });
});

describe("agent.stop and the run around it", () => {
  it("[TC-PDFLOW-976] a server that restarts after the exit command went out does not send it again", async () => {
    const h = await harness();
    const runId = await atStop(h, "idle");
    await h.restart();
    await h.wakeOnOldReport();
    await h.agent();
    await h.restart();
    await h.report();
    expect((await h.step(runId)).status).toBe("succeeded");
    expect([actions(h), h.typed]).toEqual([["send"], ["/exit"]]);
  });

  it("[TC-PDFLOW-976] the step says it is sending before the request leaves, and one that never left is sent once", async () => {
    const h = await harness();
    const runId = await atStop(h, "idle");
    const sending = await h.step(runId);
    expect(sending).toMatchObject({ dispatchId: h.submits[0]?.id ?? "", output: { phase: "sending" } });
    // The process died between writing the phase and the request's id: nothing was sent.
    const other = await harness();
    const second = await atStop(other, "busy");
    const row = await other.step(second);
    await other.patchStep(row.id, { output: { phase: "sending", program: "claude", interrupted: false, sentAt: null, after: null } });
    other.cli.state = "idle";
    await other.report();
    await other.agent();
    await other.report();
    expect((await other.step(second)).status).toBe("succeeded");
    expect(other.typed).toEqual(["/exit"]);
  });

  it("[TC-PDFLOW-977] a run cancelled after the stop key sends no exit command", async () => {
    const h = await harness();
    const runId = await atStop(h, "busy", { interrupt: true });
    await h.service.cancelRun(ORG, runId, OWNER);
    await h.agent();
    await h.report();
    await h.report();
    expect(actions(h)).toEqual(["interrupt"]);
    expect((await h.run(runId)).status).toBe("cancelled");
  });

  /**
   * The case above ends at the first look: a cancelled step is never taken up again. This one is already taken up, and
   * the run's lease, which the dispatch would refuse without, is not given back yet: only the write that comes before a
   * request (`status: "running"`, in `save` and again in `send`) can still stop it.
   */
  it("[TC-PDFLOW-977] a run cancelled while the step is on its way to the exit command sends none", async () => {
    const h = await harness({ leaseStays: true });
    const runId = await atStop(h, "busy", { interrupt: true });
    await h.agent();
    // From here on the next report is the one the exit command follows, and the step reads the host before it sends.
    const taken: string[] = [];
    h.meanwhile = async () => {
      taken.push((await h.step(runId)).status);
      await h.service.cancelRun(ORG, runId, OWNER);
    };
    await h.report();
    expect(taken).toEqual(["running"]);
    expect(actions(h)).toEqual(["interrupt"]);
    expect(h.typed).toEqual([]);
    expect((await h.run(runId)).status).toBe("cancelled");
    // The same road without the cancellation does reach the exit command.
    const other = await harness();
    await atStop(other, "busy", { interrupt: true });
    await other.agent();
    expect(actions(other)).toEqual(["interrupt"]);
    await other.report();
    expect(actions(other)).toEqual(["interrupt", "send"]);
  });

  it("[TC-PDFLOW-981] a dry run ends the program too", async () => {
    const h = await harness();
    const runId = await atStop(h, "idle", {}, { dryRun: true });
    await h.agent();
    await h.report();
    expect(await h.run(runId)).toMatchObject({ dryRun: true, status: "succeeded" });
    expect(h.typed).toEqual(["/exit"]);
  });
});
