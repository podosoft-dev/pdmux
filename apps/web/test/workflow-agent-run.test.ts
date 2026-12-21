import { readFileSync } from "node:fs";
import { defaultConfig, type NodeWords } from "#lib/workflows/graph.js";
import { agentRunDoing, agentRunLines, agentRunResult, AGENT_RUN_SAID, liveConversation } from "#lib/workflows/agent-run-view.js";
import { heldBackWords, shownHeldBackKey, wouldSendOf, wouldSendRows } from "#lib/workflows/dry-run-view.js";
import { execAttempts, saidElsewhere } from "#lib/workflows/exec-attempts.js";
import { hostCannot, nodeFields, nodeSummary, paletteGroup, permissionChoices, programIdOf } from "#lib/workflows/node-form.js";
import { jobStatus } from "#lib/workflows/job-view.js";
import { estimateOf } from "#lib/workflows/run-costs.js";
import { continueOffer, continueRefusalText } from "#lib/workflows/run-continue.js";
import { nodeStates, stepShownStatus, stepWaitingFor } from "#lib/workflows/run-model.js";
import type { WorkflowStepView } from "#lib/workflows/types.js";
import { parseWorkflow, WORKFLOW_NODE_TYPES, WORKFLOW_SCHEMA } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import en from "#lib/i18n/catalogs/app/en.json";
import ko from "#lib/i18n/catalogs/app/ko.json";

/** What Claude Code 2.1.352 printed for one prompt (recorded by the server's specs). */
const STREAM = readFileSync(new URL("../../api/src/workflows/fixtures/agent-run-stream.jsonl", import.meta.url), "utf8");
const AT = Date.parse("2026-12-16T00:00:00Z");
const config = { timeLimitMinutes: 60 };
const step = (over: Partial<WorkflowStepView>): WorkflowStepView => ({ nodeType: "agent.run", status: "waiting", waitingFor: "job", output: null, attempt: 0, ...over }) as WorkflowStepView;
const job = (over: object = {}) => ({ job: { id: "j", command: "claude", deadlineAt: "x", ...over } });
const lines = (one: WorkflowStepView, copy: typeof en.workflows = en.workflows, host: string | null = "build-1", now = AT + 192_000, runStatus: string | null = null) => agentRunLines(one, config, host, now, copy as never, "en", runStatus);

describe("an agent.run that has not ended", () => {
  it("[TC-PDAUTO-384] says what it waits for, how long Claude has worked of its limit, and that it is being stopped", () => {
    const states = [
      [step({ output: { heldFor: "offline" } }), "offline", "not connected"],
      [step({ output: { heldFor: "earlier" } }), "earlier", "started before may still be working"],
      [step({ output: { heldFor: "load-high" }, waitingFor: "time" }), "busy", "too busy"],
      [step({ status: "queued", waitingFor: "slot" }), "place", "two such jobs at a time"],
      [step({ output: job() }), "sent", "not yet said"],
      [step({ output: job({ seen: true, startedAt: "2026-12-16T00:00:00Z" }) }), "working", "3m 12s"],
      [step({ output: job({ seen: true, stop: { why: "timeout" } }) }), "stopping", "time limit has passed"],
      [step({ output: job({ stop: { why: "host-removed" } }) }), "stopping", "being removed"],
      [step({ output: job({ seen: true, stop: { why: "ended" } }) }), "stopping", "The run is over"],
    ] as const;
    for (const [one, doing, words] of states) {
      expect(agentRunDoing(one)).toBe(doing);
      expect(lines(one)).toEqual([expect.stringContaining(words)]);
      expect(lines(one, ko.workflows as never)[0]).not.toMatch(/\{|undefined/);
    }
    for (const other of [step({ status: "pending" as never }), step({ status: "succeeded", output: job({ seen: true }) }), step({ nodeType: "host.exec", output: job({ seen: true }) })]) expect(agentRunDoing(other)).toBeNull();
  });

  it("[TC-PDAUTO-384] a host whose clock is ahead did not start it in the future, and a limit that is not known is not said", () => {
    const ahead = step({ output: job({ seen: true, startedAt: "2026-12-16T01:00:00Z" }) });
    expect(lines(ahead)[0]).toContain("for 0s");
    expect(agentRunLines(ahead, null, null, AT, en.workflows as never, "en")).toEqual(["Claude is working on the host."]);
    expect(agentRunLines(step({ output: { heldFor: "offline" } }), {}, "h", AT, en.workflows as never, "en")[0]).not.toContain("{limit}");
  });

  it("[TC-PDAUTO-384] its line reads as running or stopping while its job is on the host, and as waiting before", () => {
    const shown = (one: WorkflowStepView) => stepShownStatus(one.status, one.nodeType, null, one);
    expect([shown(step({ output: job({ seen: true }) })), shown(step({ output: job({ stop: { why: "ended" } }) })), shown(step({ output: { heldFor: "offline" } })), shown(step({ status: "queued", waitingFor: "slot" }))]).toEqual(["running", "stopping", "waiting", "queued"]);
    const stopping = { ...step({ output: job({ stop: { why: "ended" } }) }), id: "s", nodeId: "work", createdAt: "2026-12-16T00:00:00Z", startedAt: null, finishedAt: null } as never;
    expect(nodeStates([stopping], AT).get("work")?.status).toBe("stopping");
    const definition = { nodes: [{ id: "start", type: "trigger.manual", config: {} }, { id: "work", type: "agent.run", config: {} }], edges: [{ id: "e", from: "start", to: "work", when: "success" }], inputs: [] };
    const offered = (steps: unknown[]) => continueOffer({ status: "cancelled", steps, inputs: {}, cleanup: { status: "none", deadlineAt: null }, subject: null } as never, definition as never, "work");
    // A second Claude would work in the same folder beside the one that is being stopped: the page says so, as the server does.
    expect(offered([stopping])).toEqual({ ok: false, code: "AGENT_RUN_STOPPING" });
    const over = offered([{ ...(stopping as object), status: "cancelled" }]);
    expect(over).not.toBeNull();
    expect(over).not.toMatchObject({ code: "AGENT_RUN_STOPPING" });
    for (const copy of [en, ko]) expect(continueRefusalText(offered([stopping]), String, copy.workflows as never)).toBe(copy.workflows.errors.AGENT_RUN_STOPPING);
    expect(jobStatus(step({ status: "cancelled", output: job({ stop: {} }) }))).toBeNull();
    for (const copy of [en, ko]) for (const word of [copy.workflows.stepStatus.stopping, copy.workflows.runView.waitingFor.job]) expect(word).toBeTruthy();
    expect(stepWaitingFor(step({}))).toBe("job");
  });

  it("[TC-PDAUTO-426] Claude that has ended is not at work, though its step is settled only when the run goes on", () => {
    const ended = step({ output: job({ seen: true, startedAt: "2026-12-16T00:00:00Z", end: { state: "exited" } }) });
    expect([agentRunDoing(ended), jobStatus(ended)]).toEqual(["ended", null]);
    for (const copy of [en, ko]) {
      for (const waits of ["paused", "needs-attention"]) expect(lines(ended, copy.workflows as never, "build-1", AT, waits)).toEqual([copy.workflows.runView.agentRun.ended.replace("{host}", "build-1")]);
      // [TC-PDAUTO-432] In any other run the step ends by itself, and nothing has to go on first.
      for (const over of ["running", "cancelled", "failed"]) expect(lines(ended, copy.workflows as never, "build-1", AT, over)).toEqual([copy.workflows.runView.agentRun.endedNow.replace("{host}", "build-1")]);
    }
    // [TC-PDAUTO-432] Cancelled, and its end is there a moment before the step's: it is still said to be stopped, not to wait.
    const cancelled = step({ output: job({ seen: true, stop: { why: "ended" }, end: { state: "stopped" } }) });
    expect([agentRunDoing(cancelled), jobStatus(cancelled)]).toEqual(["stopping", "stopping"]);
    // Also when it ended while it was being stopped.
    expect(agentRunDoing(step({ output: job({ stop: { why: "timeout" }, end: { state: "stopped" } }) }))).toBe("ended");
  });

  it("[TC-PDAUTO-423] the conversation's id and place are said in words and not again as raw rows", () => {
    const result = agentRunResult(step({ status: "succeeded", output: { answer: "", conversationId: "c-1", transcriptPath: "~/.claude/projects/-w/c-1.jsonl" } }), en.workflows as never, "en");
    expect(result).toMatchObject({ conversationId: "c-1", transcriptPath: "~/.claude/projects/-w/c-1.jsonl" });
    expect(AGENT_RUN_SAID).toEqual(expect.arrayContaining(["conversationId", "transcriptPath"]));
    expect(agentRunResult(step({ status: "succeeded", output: { answer: "" } }), en.workflows as never, "en")).toBeNull();
  });

  it("[TC-PDAUTO-384] what it prints is read as a conversation: a start that was cut is said, and the line being written is no broken one", () => {
    const whole = liveConversation([{ text: STREAM, missing: false }]);
    expect(whole?.entries.map((entry) => entry.kind)).toEqual(["tool", "answer"]);
    expect(whole).toMatchObject({ broken: 0, unknown: 0, startMissing: false });
    const cut = liveConversation([{ text: `${STREAM.slice(2_900)}{"type":"assis`, missing: true }]);
    expect(cut).toMatchObject({ broken: 0, startMissing: true });
    expect(liveConversation([{ text: `${STREAM}not json\n`, missing: false }])?.broken).toBe(1);
    expect(liveConversation([{ text: "\n", missing: false }])).toBeNull();
  });
});

describe("an agent.run that has ended", () => {
  const output = { answer: "a <b>x</b>\u202e", answerCut: true, turns: 12, exitCode: 0, costUsd: 0.25, apiKeySource: "none", stderr: "warn", jobId: "j", conversationId: "c", transcriptPath: "~/x.jsonl" };

  it("[TC-PDAUTO-384] shows the answer as text and the turns, and an exit code and an error output of a failure alone", () => {
    const good = agentRunResult(step({ status: "succeeded", output }), en.workflows as never, "en");
    expect(good).toMatchObject({ answer: "a <b>x</b>[U+202E]", answerCut: true, stderr: "", facts: [{ key: "turns", value: "12" }] });
    const bad = agentRunResult(step({ status: "failed", output: { ...output, exitCode: 1 } }), en.workflows as never, "en");
    expect(bad).toMatchObject({ stderr: "warn", facts: [{ key: "turns" }, { key: "exit", value: "1" }] });
    expect(agentRunResult(step({ status: "failed", output: { exitCode: -1, timedOut: true } }), en.workflows as never, "en")).toBeNull();
    expect(agentRunResult(step({ output }), en.workflows as never, "en")).toBeNull();
  });

  it("[TC-PDAUTO-433] shows no exit code of a Claude that pdmux stopped, and the one of its own failure", () => {
    const keys = (over: Partial<WorkflowStepView>) => agentRunResult(step({ status: "failed", output: { ...output, exitCode: 143 }, ...over }), en.workflows as never, "en")?.facts.map((fact) => fact.key);
    expect(keys({ status: "cancelled" })).toEqual(["turns"]);
    expect(keys({ output: { ...output, exitCode: 143, timedOut: true } })).toEqual(["turns"]);
    for (const code of ["AGENT_RUN_STOPPED", "AGENT_RUN_TIMEOUT", "AGENT_RUN_HOST_REMOVED"]) expect(keys({ code }), code).toEqual(["turns"]);
    expect(keys({ code: "AGENT_EXITED" })).toEqual(["turns", "exit"]);
  });

  it("[TC-PDAUTO-384] no raw row repeats what is said", () => {
    expect(AGENT_RUN_SAID.filter((key) => !saidElsewhere("agent.run", output).has(key))).toEqual([]);
  });

  it("[TC-PDAUTO-384] its cost is an estimate with how it was signed in, nothing when it is zero, and its attempts' are estimates too", () => {
    expect(estimateOf(step({ status: "succeeded", output }))).toEqual({ usd: 0.25, signIn: "none" });
    for (const costUsd of [0, null]) expect(estimateOf(step({ status: "succeeded", output: { costUsd } }))).toBeNull();
    const { kept } = execAttempts({ nodeType: "agent.run", output: { previousAttempts: [{ at: "2026-12-16T00:10:00Z", startedAt: "2026-12-16T00:00:00Z", code: "AGENT_RUN_TIMEOUT", message: "x", costUsd: 0.5 }] } }, en.workflows.runView, "en");
    expect(kept).toMatchObject([{ number: 1, elapsedMs: 600_000, estimated: true, exitCode: null, reason: { text: en.workflows.runView.codes.AGENT_RUN_TIMEOUT } }]);
  });

  it("[TC-PDAUTO-384] says since when a job that could not be confirmed is gone", () => {
    expect(lines(step({ status: "needs-attention" as never, output: { goneAt: "2026-12-16T00:05:00Z" } }))).toEqual([expect.stringContaining("no longer running on build-1 since")]);
  });
});

describe("agent.run in the editor", () => {
  const fields = Object.fromEntries(nodeFields("agent.run").map((spec) => [spec.name, spec.widget]));

  it("[TC-PDAUTO-386] a new one stands beside the AI decision, has a limit, and asks for the rest with the fields a start has", () => {
    expect([paletteGroup("agent.run"), paletteGroup("agent.judge")]).toEqual(["agent", "agent"]);
    expect(defaultConfig("agent.run", {} as NodeWords)).toEqual(config);
    expect(fields).toMatchObject({ prompt: "textarea", model: "model", effort: "effort", permissionMode: "permission", hostId: "host", session: "session", timeLimitMinutes: "number" });
    const node = { id: "work", type: "agent.run", config: { ...defaultConfig("agent.run"), prompt: "Fix\n it", hostId: "11111111-1111-4111-8111-111111111111" }, position: { x: 0, y: 0 } };
    expect(nodeSummary(node as never, en.workflows as never)).toBe("Fix it");
    const parsed = parseWorkflow({ schema: WORKFLOW_SCHEMA, name: "w", inputs: [], nodes: [{ id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } }, node], edges: [{ id: "e", from: "start", to: "work", when: "success" }] });
    expect(parsed.ok).toBe(true);
  });

  it("[TC-PDAUTO-385] it offers Claude's own modes, but not a plan nobody could approve", () => {
    const claude = { permissions: ["plan", "planBypass", "bypass"] };
    expect(permissionChoices(claude, "agent.run")).toEqual(["plan", "bypass"]);
    expect(permissionChoices(claude)).toContain("planBypass");
    expect([programIdOf({ type: "agent.run", config: {} }), programIdOf({ type: "agent.start", config: { program: "codex" } })]).toEqual(["claude", "codex"]);
  });

  it("[TC-PDAUTO-387] a Windows host is said to be unable where it is chosen; one that never said its system is not", () => {
    const host = (os: string | null) => ({ id: "h", label: "h", tags: [], os });
    expect(["windows", "Windows 11", "linux", null].map((os) => hostCannot("agent.run", host(os)))).toEqual([true, true, false, false]);
    expect([hostCannot("host.exec", host("windows")), hostCannot("agent.run", undefined)]).toEqual([false, false]);
  });

  it("[TC-PDAUTO-386] each hint is about a setting it has, in both languages", () => {
    for (const copy of [en, ko]) {
      const hints = Object.keys(copy.workflows.typeFieldHints["agent.run"]);
      const rules = Object.keys(copy.workflows.typeFieldRules["agent.run"]);
      expect([...hints, ...rules].filter((name) => !Object.hasOwn(WORKFLOW_NODE_TYPES["agent.run"]!.fields, name))).toEqual([]);
      expect(hints).toContain("timeLimitMinutes");
      // What Claude may not do without a person to ask is read before the mode is chosen, not behind a hint.
      expect(rules).toContain("permissionMode");
      expect(copy.auditActions["workflow_agent-run"]).toContain("Claude");
    }
  });
});

describe("a dry run of an agent.run", () => {
  it("[TC-PDAUTO-386] says in words what would have started, and of the prompt its length alone", () => {
    const output = { answer: "", conversationId: null, sent: false, wouldSend: { kind: "agent-run", host: "build-1", command: "claude", cwd: "/srv/app", model: null, effort: "high", permissionMode: "acceptEdits", timeLimitMinutes: 60, promptLength: 1234 } };
    const view = wouldSendOf(output)!;
    expect(heldBackWords(view, en.workflows as never)).toEqual({ sentence: "Claude not started (dry run)", heading: "Would have started" });
    expect(wouldSendRows(view, en.workflows as never, "en").map((row) => `${row.label}: ${row.text}`)).toEqual([
      "Host: build-1", "Command: claude", `${en.workflows.dryRun.rows.folder}: /srv/app`, "Effort: high", "Permissions: Accept edits", "Time limit: 60 minutes", "Prompt: 1,234 characters",
    ]);
    expect(Object.keys(output).filter((key) => shownHeldBackKey(key, view.kind))).toEqual([]);
  });
});
