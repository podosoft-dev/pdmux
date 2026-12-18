import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";

import { outcomeOf } from "../automation/session-dispatch.service";
import { closeDatabase, stopFlow, stopHarness, type HarnessOptions, type StopHarness } from "./agent-stop.fixture";

/**
 * `agent.stop` saying what its own stop key caused. The two cases are Claude Code 2.1.351's, measured
 * 2026-12-17 in 91 tries of `agent.stop` (`interrupt: true`) right after an `agent.prompt` whose turn
 * opens a permission question: 4 times the key refused a question drawn a tenth of a second before
 * it (the CLI's PermissionRequest hook had come, nothing came after it), and 52 times the CLI, stopped
 * before its first output, put the prompt back in its input box. The fake agent answers as
 * `dispatch.go` does (`QUESTION_REFUSED`, the tool last in parentheses), and only to a `busyOnly` key.
 */

setDefaultTimeout(20_000);

afterAll(closeDatabase);

const harness = (options: HarnessOptions = {}): Promise<StopHarness> => stopHarness(options);
const actions = (h: StopHarness): string[] => h.submits.map((sent) => sent.action);

/** The prompt the measured runs sent before their stop. */
const PROMPT = { id: "ask", type: "agent.prompt", config: { session: "pick", text: "LAB:race-claude DLY=0.8" } };

/** The flow up to its stop step, which then first looks at a session that is `state`. */
async function atStop(h: StopHarness, state: string, config: Record<string, unknown> = {}, flow: Parameters<typeof stopFlow>[1] = {}): Promise<string> {
  const runId = await h.start(stopFlow(config, flow));
  h.cli.state = state;
  await h.report(1_000);
  return runId;
}

/** A run that sent its prompt, then reaches the stop step while the turn the prompt began works. */
async function afterPrompt(h: StopHarness, config: Record<string, unknown> = { interrupt: true }): Promise<string> {
  // The fake CLI takes the prompt and stays; the test says what it does next.
  h.cli.onExit = "stays";
  const runId = await h.start(stopFlow(config, { before: [PROMPT] }));
  await h.pass(1_000);
  expect(actions(h)).toEqual(["send"]);
  await h.agent();
  expect(h.typed).toEqual(["LAB:race-claude DLY=0.8"]);
  h.cli.state = "busy";
  await h.report(1_000);
  return runId;
}

describe("agent.stop and a question its stop key refused", () => {
  it("[TC-PDAUTO-265] sends no exit command, fails with the tool named, and is not tried again", async () => {
    const h = await harness();
    Object.assign(h.cli, { onInterrupt: "refuses-question", refusedTool: "Bash" });
    const runId = await atStop(h, "busy", { interrupt: true }, { stop: { retry: { attempts: 3, delayMs: 1_000 } } });
    expect(h.submits).toMatchObject([{ action: "interrupt", request: { busyOnly: true } }]);
    await h.agent();
    await h.report();
    await h.pass(60_000);
    const step = await h.step(runId);
    expect(step).toMatchObject({ status: "failed", code: "STOP_QUESTION_REFUSED", attempt: 0, output: { interrupted: true, sentAt: null, refusedTool: "Bash" } });
    expect(step.message).toContain("about Bash");
    expect(step.output).not.toHaveProperty("phase");
    expect(actions(h)).toEqual(["interrupt"]);
    expect([h.presses, h.typed]).toEqual([1, []]);
  });

  it("[TC-PDAUTO-265] says the same with no tool when the hook named none", async () => {
    const h = await harness();
    h.cli.onInterrupt = "refuses-question";
    const runId = await atStop(h, "busy", { interrupt: true });
    await h.agent();
    const step = await h.step(runId);
    expect(step).toMatchObject({ status: "failed", code: "STOP_QUESTION_REFUSED", output: { interrupted: true } });
    expect(step.output).not.toHaveProperty("refusedTool");
    expect(step.message).not.toContain("about");
  });

  it("[TC-PDAUTO-284] the stop key's dispatch is kept as failed, not refused: the key was pressed", async () => {
    // A refused dispatch says nothing was typed or pressed; this key went in and took the question with it.
    expect(outcomeOf("interrupt", "QUESTION_REFUSED")).toBe("failed");
    const h = await harness();
    h.cli.onInterrupt = "refuses-question";
    const runId = await atStop(h, "busy", { interrupt: true });
    await h.agent();
    expect(h.submits.map((sent) => h.dispatchStatus(sent.id))).toEqual(["failed"]);
    expect(await h.step(runId)).toMatchObject({ status: "failed", code: "STOP_QUESTION_REFUSED", attempt: 0 });
  });

  it("[TC-PDAUTO-295] an answer that the key refused a question, read after the time limit, still says so", async () => {
    const h = await harness();
    Object.assign(h.cli, { onInterrupt: "refuses-question", refusedTool: "Bash" });
    const runId = await atStop(h, "busy", { interrupt: true });
    expect(actions(h)).toEqual(["interrupt"]);
    // The agent holds the key and answers only as the step takes the request back at its time limit.
    h.answersAtTakeBack = true;
    await h.pass(61_000);
    expect(h.answersAtTakeBack).toBe(false);
    const step = await h.step(runId);
    expect(step).toMatchObject({ status: "failed", code: "STOP_QUESTION_REFUSED", output: { interrupted: true, sentAt: null, refusedTool: "Bash" } });
    expect(step.message).toContain("about Bash");
    expect(step.output).not.toHaveProperty("phase");
    expect([actions(h), h.presses, h.typed]).toEqual([["interrupt"], 1, []]);
  });

  it("[TC-PDAUTO-295] a request still unanswered after the time limit stays unconfirmed", async () => {
    const h = await harness();
    h.cli.onInterrupt = "refuses-question";
    const runId = await atStop(h, "busy", { interrupt: true });
    await h.pass(61_000);
    expect(await h.step(runId)).toMatchObject({ status: "failed", code: "STOP_UNCONFIRMED", output: { interrupted: true } });
  });

  it("[TC-PDAUTO-266] a question that opens once the key stopped the turn is the program asking, as before", async () => {
    const h = await harness();
    const runId = await atStop(h, "busy", { interrupt: true });
    await h.agent();
    h.cli.state = "waiting";
    await h.report();
    expect(await h.step(runId)).toMatchObject({ status: "failed", code: "STOP_ASKING", output: { interrupted: true, sentAt: null } });
    expect([h.presses, h.typed]).toEqual([1, []]);
  });

  it("[TC-PDAUTO-267] an agent from before this answer presses the key and ends the CLI as before, with no version refusal", async () => {
    const h = await harness({ agentVersion: "0.1.51" });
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
});

describe("agent.stop and text in the input box after its stop key", () => {
  it("[TC-PDAUTO-268] the run's own prompt put back by the program is said to be so, and nothing is typed", async () => {
    const h = await harness();
    // A person typed in this session a minute before the run: that is not after its prompt.
    h.cli.humanInputAt = Math.floor(h.clock.now / 1000) - 60;
    h.cli.onInterrupt = "returns-prompt";
    const runId = await afterPrompt(h);
    expect(actions(h)).toEqual(["send", "interrupt"]);
    await h.agent();
    await h.report();
    const step = await h.step(runId, "stop");
    expect(step).toMatchObject({ status: "failed", code: "STOP_PROMPT_RETURNED", output: { interrupted: true, sentAt: null } });
    expect(step.message).toContain("prompt back in the input box");
    expect(actions(h)).toEqual(["send", "interrupt"]);
    expect([h.presses, h.typed, h.cli.state]).toEqual([1, ["LAB:race-claude DLY=0.8"], "draft"]);
  });

  it("[TC-PDAUTO-268] with no person's input recorded at all, the agent's comparison says it is the run's prompt; an older agent's time rule cannot", async () => {
    // An agent that compared the box with the text it sent (0.1.52 on): the run's own prompt, nothing typed.
    let h = await harness({ agentVersion: "0.1.52" });
    h.cli.onInterrupt = "returns-prompt";
    let runId = await afterPrompt(h);
    await h.agent();
    expect(h.cli.humanInputAt).toBeUndefined();
    await h.report();
    expect(await h.step(runId, "stop")).toMatchObject({ status: "failed", code: "STOP_PROMPT_RETURNED", output: { interrupted: true } });
    expect([h.presses, h.typed]).toEqual([1, ["LAB:race-claude DLY=0.8"]]);

    // An older agent says nothing of the box, and with no input recorded the text may be somebody's: a tmux session's own typing is not seen.
    h = await harness({ agentVersion: "0.1.51" });
    h.cli.onInterrupt = "returns-prompt";
    runId = await afterPrompt(h);
    await h.agent();
    await h.report();
    expect(await h.step(runId, "stop")).toMatchObject({ status: "failed", code: "STOP_DRAFT", output: { interrupted: true } });
    expect([h.presses, h.typed]).toEqual([1, ["LAB:race-claude DLY=0.8"]]);
  });

  it("[TC-PDAUTO-269] with a person's input since the run's prompt it is somebody's text, as before", async () => {
    const h = await harness();
    h.cli.onInterrupt = "returns-prompt";
    const runId = await afterPrompt(h);
    await h.agent();
    // The person typed in the second the key went in: input in the prompt's second or later counts.
    h.cli.humanInputAt = Math.floor(h.clock.now / 1000);
    await h.report();
    expect(await h.step(runId, "stop")).toMatchObject({ status: "failed", code: "STOP_DRAFT", output: { interrupted: true } });
    expect(h.typed).toEqual(["LAB:race-claude DLY=0.8"]);
  });

  it("[TC-PDAUTO-270] a stop that pressed no key calls the text somebody's, whoever wrote it", async () => {
    const h = await harness();
    const runId = await afterPrompt(h, {});
    h.cli.state = "draft";
    await h.report();
    expect(await h.step(runId, "stop")).toMatchObject({ status: "failed", code: "STOP_DRAFT", output: { interrupted: false } });

    // Nor with interrupt, when the text was there before any key.
    const other = await harness();
    other.cli.onExit = "stays";
    const otherRun = await other.start(stopFlow({ interrupt: true }, { before: [PROMPT] }));
    await other.pass(1_000);
    await other.agent();
    other.cli.state = "draft";
    await other.report(1_000);
    expect(await other.step(otherRun, "stop")).toMatchObject({ status: "failed", code: "STOP_DRAFT", output: { interrupted: false } });
    expect([other.presses, actions(other)]).toEqual([0, ["send"]]);
  });

  it("[TC-PDAUTO-271] a run that sent the session nothing calls the text after its key somebody's", async () => {
    const h = await harness();
    h.cli.onInterrupt = "returns-prompt";
    const runId = await atStop(h, "busy", { interrupt: true });
    await h.agent();
    await h.report();
    expect(await h.step(runId)).toMatchObject({ status: "failed", code: "STOP_DRAFT", output: { interrupted: true } });
    expect([h.presses, h.typed]).toEqual([1, []]);
  });

  it("[TC-PDAUTO-271] a run that only started the CLI sent it no prompt to put back", async () => {
    const h = await harness();
    h.cli.state = "shell";
    await h.report(0);
    const runId = await h.start(stopFlow({ interrupt: true }, { want: "shell", before: [{ id: "cli", type: "agent.start", config: { session: "pick", program: "claude" } }] }));
    await h.pass(1_000);
    await h.agent();
    // The CLI it started went to work on something nobody in this run asked for (a person's CLI hook, a resumed turn).
    Object.assign(h.cli, { state: "busy", onInterrupt: "returns-prompt" });
    await h.report();
    expect(actions(h)).toEqual(["start", "interrupt"]);
    await h.agent();
    await h.report();
    expect(await h.step(runId)).toMatchObject({ status: "failed", code: "STOP_DRAFT", output: { interrupted: true } });
    expect([h.presses, h.typed]).toEqual([1, []]);
  });

  it("[TC-PDAUTO-271] nor did a run that only answered the CLI's question", async () => {
    const h = await harness();
    h.cli.onInterrupt = "returns-prompt";
    const runId = await atStop(h, "waiting", { interrupt: true }, { before: [{ id: "reply", type: "agent.answer", config: { session: "pick", choice: 1 } }] });
    expect(actions(h)).toEqual(["keys"]);
    await h.agent();
    await h.report();
    expect(actions(h)).toEqual(["keys", "interrupt"]);
    await h.agent();
    await h.report();
    expect(await h.step(runId)).toMatchObject({ status: "failed", code: "STOP_DRAFT", output: { interrupted: true } });
    expect([h.presses, h.typed]).toEqual([1, []]);
  });
});

describe("agent.stop and the agent's word on the input box after its stop key", () => {
  it("[TC-PDAUTO-301] the box holds exactly the run's prompt: STOP_PROMPT_RETURNED with no person's input recorded", async () => {
    const h = await harness({ agentVersion: "0.1.52" });
    h.cli.onInterrupt = "returns-prompt";
    const runId = await afterPrompt(h);
    await h.agent();
    await h.report();
    const step = await h.step(runId, "stop");
    expect(step).toMatchObject({ status: "failed", code: "STOP_PROMPT_RETURNED", output: { interrupted: true, sentAt: null } });
    expect(step.message).toContain("prompt back in the input box");
    expect(actions(h)).toEqual(["send", "interrupt"]);
  });

  it("[TC-PDAUTO-301] one character different is somebody's text, even with a person's input from before the prompt", async () => {
    const h = await harness({ agentVersion: "0.1.52" });
    // The time rule alone would call this the run's prompt.
    h.cli.humanInputAt = Math.floor(h.clock.now / 1000) - 60;
    Object.assign(h.cli, { onInterrupt: "returns-prompt", box: "LAB:race-claude DLY=0.8!" });
    const runId = await afterPrompt(h);
    await h.agent();
    await h.report();
    expect(await h.step(runId, "stop")).toMatchObject({ status: "failed", code: "STOP_DRAFT", output: { interrupted: true } });
    expect([h.presses, h.typed]).toEqual([1, ["LAB:race-claude DLY=0.8"]]);
  });

  it("[TC-PDAUTO-301] a person who typed through a viewer after the key makes it theirs, whatever the agent saw", async () => {
    const h = await harness({ agentVersion: "0.1.52" });
    h.cli.onInterrupt = "returns-prompt";
    const runId = await afterPrompt(h);
    await h.agent();
    await h.pass(2_000);
    h.cli.humanInputAt = Math.floor(h.clock.now / 1000);
    await h.report();
    expect(await h.step(runId, "stop")).toMatchObject({ status: "failed", code: "STOP_DRAFT", output: { interrupted: true } });
  });

  it("[TC-PDAUTO-301] an agent before 0.1.52 is judged by the time rule, as before", async () => {
    const h = await harness({ agentVersion: "0.1.51" });
    h.cli.humanInputAt = Math.floor(h.clock.now / 1000) - 60;
    Object.assign(h.cli, { onInterrupt: "returns-prompt", box: "somebody else's words" });
    const runId = await afterPrompt(h);
    await h.agent();
    await h.report();
    expect(await h.step(runId, "stop")).toMatchObject({ status: "failed", code: "STOP_PROMPT_RETURNED", output: { interrupted: true } });
  });

  it("[TC-PDAUTO-301] an agent before 0.1.52 that says the box is the prompt is still judged by the time rule", async () => {
    const h = await harness({ agentVersion: "0.1.51" });
    // Its word alone would call this the run's prompt; with no person's input recorded the time rule cannot.
    Object.assign(h.cli, { onInterrupt: "returns-prompt", saysBoxAnyVersion: true });
    const runId = await afterPrompt(h);
    await h.agent();
    await h.report();
    expect(await h.step(runId, "stop")).toMatchObject({ status: "failed", code: "STOP_DRAFT", output: { interrupted: true } });
  });

  it("[TC-PDAUTO-301] a draft the session left and came back to after the answer is another box: the time rule", async () => {
    const h = await harness({ agentVersion: "0.1.52" });
    h.cli.onInterrupt = "returns-prompt";
    const runId = await afterPrompt(h);
    await h.agent();
    // Somebody at a local tmux client, which records no input: the CLI worked on something, then a draft again.
    h.cli.state = "busy";
    await h.report(1_000);
    expect(await h.step(runId, "stop")).toMatchObject({ status: "waiting" });
    h.cli.state = "draft";
    await h.report(1_000);
    expect(await h.step(runId, "stop")).toMatchObject({ status: "failed", code: "STOP_DRAFT", output: { interrupted: true } });
  });

  it("[TC-PDAUTO-301] a screen that wrote after the answer's look is another box: the time rule", async () => {
    const h = await harness({ agentVersion: "0.1.52" });
    h.cli.onInterrupt = "returns-prompt";
    const runId = await afterPrompt(h);
    await h.agent();
    h.cli.lastOutputAt = Math.floor(h.clock.now / 1000) + 1;
    await h.report();
    expect(await h.step(runId, "stop")).toMatchObject({ status: "failed", code: "STOP_DRAFT", output: { interrupted: true } });
  });
});
