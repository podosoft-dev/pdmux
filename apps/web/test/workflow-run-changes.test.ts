import { RUN_EDIT_CHANGEABLE, RUN_EDIT_KEPT, WORKFLOW_SCHEMA, type WorkflowDefinition, type WorkflowNode } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import type { Messages } from "../src/lib/i18n/messages";
import { toFlowNodes } from "../src/lib/workflows/canvas-model";
import { indexIssues } from "../src/lib/workflows/graph";
import { changedNodes, changeText, editableNodes, editedStep, interruptMiss, interruptNotices, recoverableStep, timelineEvents, type InterruptMiss } from "../src/lib/workflows/run-changes";
import type { WorkflowRunChange, WorkflowStepView } from "../src/lib/workflows/types";

const at = { x: 0, y: 0 };
const T0 = Date.parse("2026-12-09T10:00:00.000Z");
const iso = (seconds: number): string => new Date(T0 + seconds * 1000).toISOString();

const definition: WorkflowDefinition = {
  schema: WORKFLOW_SCHEMA,
  name: "run",
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: at },
    { id: "gate", type: "approval", config: { title: "Go?", options: [{ id: "go", label: "Go" }] }, position: at },
    { id: "cmd", type: "host.exec", config: { command: "make" }, position: at },
    { id: "after", type: "notify", config: { title: "done" }, position: at },
  ],
  edges: [
    { id: "e1", from: "start", to: "gate", when: "success" },
    { id: "e2", from: "gate", to: "cmd", when: "success" },
    { id: "e3", from: "cmd", to: "after", when: "success" },
  ],
};

function step(nodeId: string, status: WorkflowStepView["status"], extra: Partial<WorkflowStepView> = {}): WorkflowStepView {
  return {
    id: `s-${nodeId}`, nodeId, nodeType: "x", status, attempt: 0, branch: null, code: null, message: null, output: null, hostId: null,
    waitingFor: null, deadlineAt: null, decision: null, started: status !== "queued", createdAt: iso(0), startedAt: null, finishedAt: null, ...extra,
  };
}

const copy = english.workflows as unknown as Messages["workflows"];

describe("run changes as the run view reads them", () => {
  it("[TC-PDFLOW-017] offers changes only on steps the run has not taken, never the trigger, and none on a finished run", () => {
    const steps = [step("start", "succeeded"), step("gate", "waiting"), step("cmd", "queued")];
    expect([...editableNodes({ status: "running" }, definition, steps)].sort()).toEqual(["after", "cmd"]);
    expect([...editableNodes({ status: "running" }, definition, [...steps.slice(0, 2), step("cmd", "queued", { started: true })])]).toEqual(["after"]);
    expect(editableNodes({ status: "succeeded" }, definition, steps).size).toBe(0);
  });

  it("[TC-PDWEB-476] sends what an edit may set and the step's type, never its group, its id or its place", () => {
    const whole: Required<Pick<WorkflowNode, "id" | "type" | "position" | "config" | "name" | "timeoutMs" | "retry" | "onError">> & { group: string } = {
      id: "cmd", type: "host.exec", position: at, group: "review", name: "Look", config: { command: "make" }, timeoutMs: 60_000, retry: { attempts: 2, delayMs: 1_000 }, onError: "continue",
    };
    expect(Object.keys(whole).sort()).toEqual([...RUN_EDIT_CHANGEABLE, ...RUN_EDIT_KEPT].sort());
    const { id: _id, position: _position, group: _group, ...sent } = whole;
    expect(editedStep(whole)).toEqual(sent);
    // What the step does not have is left out, not sent empty.
    expect(Object.keys(editedStep({ id: "cmd", type: "host.exec", config: {}, position: at })).sort()).toEqual(["config", "type"]);
  });

  it("[TC-PDFLOW-017] offers a retry for the step that stopped the run, and none when another branch was cut off", () => {
    const attention = [step("start", "succeeded"), step("gate", "succeeded"), step("cmd", "needs-attention")];
    expect(recoverableStep({ status: "needs-attention" }, definition, attention)?.nodeId).toBe("cmd");
    const failed = [step("start", "succeeded"), step("gate", "succeeded"), step("cmd", "failed")];
    expect(recoverableStep({ status: "failed" }, definition, failed)?.nodeId).toBe("cmd");
    expect(recoverableStep({ status: "failed" }, definition, [...failed, step("after", "cancelled", { code: "RUN_ENDED" })])).toBeNull();
    expect(recoverableStep({ status: "running" }, definition, attention)).toBeNull();
  });

  it("[TC-PDFLOW-017] marks what a person changed on the graph and in the timeline, by name, in both languages", () => {
    const changes: WorkflowRunChange[] = [
      { at: iso(5), byId: "u", byName: "Ada", action: "update", nodeId: "cmd", fields: ["config.args"], revision: 3 },
      { at: iso(6), byId: "u", byName: "Ada", action: "insert", nodeId: "cmd", newNodeId: "approval", position: "before", revision: 4 },
      { at: iso(7), byId: "u", byName: "Ada", action: "delete", nodeId: "after", revision: 5 },
    ];
    expect([...changedNodes(changes)].sort()).toEqual(["approval", "cmd"]);
    const nodes = toFlowNodes(definition, indexIssues([]), copy, [], new Map([["cmd", { status: null, elapsed: null, changed: true }]]));
    expect(nodes.find((node) => node.id === "cmd")?.data).toMatchObject({ changed: true, run: true });
    expect(nodes.find((node) => node.id === "cmd")?.data.status).toBeUndefined();

    const events = timelineEvents([step("start", "succeeded", { createdAt: iso(0) }), step("gate", "succeeded", { createdAt: iso(10) })], changes);
    expect(events.entries.map((event) => (event.kind === "step" ? event.step.nodeId : event.change.action))).toEqual(["start", "update", "insert", "delete", "gate"]);
    const title = (id: string): string => id.toUpperCase();
    expect(changes.map((change) => changeText(change, title, copy))).toEqual(["Ada changed CMD", "Ada put APPROVAL before CMD", "Ada took AFTER out"]);
    const ko = korean.workflows as unknown as Messages["workflows"];
    expect(changeText(changes[0] as WorkflowRunChange, title, ko)).toBe("Ada 님이 CMD 단계를 바꿨습니다");
    for (const action of ["update", "delete", "insertBefore", "insertAfter", "pause", "resume", "retry", "skip", "continue"]) {
      expect(Object.keys(korean.workflows.runView.changes)).toContain(action);
    }
  });
});

describe("[TC-PDFLOW-061] a cancel that interrupted the AI CLIs, in the timeline", () => {
  it("says how many sessions' turns it stopped, in each language, and marks no step", () => {
    const cancel: WorkflowRunChange = {
      at: iso(9), byId: "u", byName: "Ada", action: "cancel", revision: 6,
      interrupts: [
        { hostId: "h", sessionKey: "$1", outcome: "ok" },
        { hostId: "h", sessionKey: "$2", outcome: "INTERRUPT_NO_EFFECT" },
        { hostId: "g", sessionKey: "$7", outcome: "AGENT_TOO_OLD" },
      ],
    };
    const title = (id: string): string => id;
    expect(changeText(cancel, title, copy)).toBe("Ada cancelled the run and stopped the coding CLI's work in 1 of 3 sessions");
    const ko = korean.workflows as unknown as Messages["workflows"];
    expect(changeText(cancel, title, ko)).not.toMatch(/\{|cancel/);
    expect(changedNodes([cancel]).size).toBe(0);
  });

  it("says apart the sessions asked to stop that did not answer in time, which may still stop", () => {
    const cancel: WorkflowRunChange = {
      at: iso(9), byId: "u", byName: "Ada", action: "cancel", revision: 6,
      interrupts: [
        { hostId: "h", sessionKey: "$1", outcome: "ok" },
        { hostId: "h", sessionKey: "$2", outcome: "SENT_UNCONFIRMED" },
        { hostId: "g", sessionKey: "$7", outcome: "TIMEOUT" },
      ],
    };
    const title = (id: string): string => id;
    expect(changeText(cancel, title, copy)).toBe("Ada cancelled the run and stopped the coding CLI's work in 1 of 3 sessions; 1 did not answer in time and may still stop");
    const ko = korean.workflows as unknown as Messages["workflows"];
    const words = ko.runView.changes as Record<string, string>;
    expect(changeText(cancel, title, ko)).toBe(words.cancelUnconfirmed?.replace("{name}", "Ada").replace("{stopped}", "1").replace("{sessions}", "3").replace("{unconfirmed}", "1"));
    expect(changeText(cancel, title, ko)).not.toMatch(/\{|cancel/);
  });

  it("names the program as the editor does, and says the turn stops in every session the run still holds", () => {
    for (const catalog of [english, korean]) {
      const words = catalog.workflows;
      // The palette's group names the program; the settings screen keeps its own title.
      const program = words.editor.groups.agent.toLowerCase();
      const settingsTab = catalog.aiPrograms.title.toLowerCase().replace(/s$/, "");
      const cancelCopy = [words.runView.cancelInterrupt, words.settings.onCancelValues.interrupt, words.settings.onCancelInterrupts, words.runView.changes.cancel, words.runView.changes.cancelUnconfirmed];
      for (const text of cancelCopy) expect(text.toLowerCase(), text).toContain(program);
      // PROGRAM_UNKNOWN is about the definition in settings, so it names the settings tab.
      const elsewhere = Object.entries(words.issues).filter(([code]) => code !== "PROGRAM_UNKNOWN").map(([, text]) => text).map((text) => text.toLowerCase().replaceAll(words.sheet.programSettings.toLowerCase(), ""));
      for (const text of [...cancelCopy.map((entry) => entry.toLowerCase()), ...elsewhere]) expect(text, text).not.toContain(settingsTab);
    }
    // Not "the programs this run started": the engine stops the turn in each session it still holds.
    expect(english.workflows.runView.cancelInterrupt).not.toMatch(/started/);
    expect(english.workflows.settings.onCancelInterrupts).toMatch(/each session the run still holds/);
  });
});

describe("[TC-PDFLOW-068] a cancel's interrupt that did not stop a session, in words", () => {
  const HOST = "11111111-1111-4111-8111-111111111111";
  const pick = step("pick", "succeeded", {
    nodeType: "session.pick",
    output: { hostId: HOST, hostLabel: "build-1", backend: "native", sessionKey: "n-7", sessionName: "claude-work" },
  });
  const cancel = (outcomes: Array<[string, string]>): WorkflowRunChange => ({
    at: iso(9), byId: "u", byName: "Ada", action: "cancel", revision: 6,
    interrupts: outcomes.map(([sessionKey, outcome]) => ({ hostId: HOST, sessionKey, outcome })),
  });

  it("reads every outcome the engine records: a stop is no notice, and a code it does not know is not a stop", () => {
    const expected: Record<string, InterruptMiss | null> = {
      ok: null,
      SESSION_ENGINE_UPDATE_REQUIRED: "engine",
      AGENT_TOO_OLD: "agent",
      HOST_DISPATCH_UNSUPPORTED: "agent",
      KEY_UNKNOWN: "agent",
      DISPATCH_UNSUPPORTED: "agent",
      HOST_OFFLINE: "offline",
      HOST_DISABLED: "offline",
      HOST_NOT_FOUND: "offline",
      SESSION_AUTOMATION_OFF: "automationOff",
      AUTOMATION_DISABLED: "automationOff",
      AUTOMATION_PAUSED: "automationOff",
      DISPATCH_DISABLED: "automationOff",
      SESSION_LEASED: "taken",
      TIMEOUT: "late",
      SENT_UNCONFIRMED: "unconfirmed",
      INTERRUPT_NO_EFFECT: "noEffect",
      NOT_READY: "unclear",
      SESSION_NOT_FOUND: "gone",
      NOT_AI_CLI: "noCli",
      // The agent's catch-all codes and a dispatch status recorded as the outcome.
      DISPATCH_FAILED: "failed",
      DISPATCH_TIMEOUT: "failed",
      AGENT_BUSY: "failed",
      failed: "failed",
      A_CODE_ADDED_LATER: "failed",
    };
    expect(Object.fromEntries(Object.keys(expected).map((outcome) => [outcome, interruptMiss(outcome)]))).toEqual(expected);
  });

  it("names the session a cancel left running under an older engine, says its CLI may still be working, and where to stop it", () => {
    const notices = interruptNotices([cancel([["n-1", "ok"], ["n-7", "SESSION_ENGINE_UPDATE_REQUIRED"]])], [pick], copy);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ hostId: HOST, sessionKey: "n-7", miss: "engine", needsHand: true, session: { sessionName: "claude-work", hostLabel: "build-1", backend: "native" } });
    expect(notices[0]?.text).toBe(
      "The coding CLI in claude-work on build-1 was not stopped and may still be working: that session runs in an older session engine, which cannot take the stop key. Open that terminal and stop it there.",
    );
  });

  it("asks for a hand only where a turn may go on, and says the rest plainly", () => {
    const notices = interruptNotices([cancel([["n-7", "SESSION_NOT_FOUND"], ["n-8", "NOT_AI_CLI"], ["n-9", "HOST_OFFLINE"]])], [pick], copy);
    expect(notices.map((notice) => [notice.miss, notice.needsHand])).toEqual([["gone", false], ["noCli", false], ["offline", true]]);
    // No pick named n-9: it is named by its key, and there is no session to open.
    expect(notices[2]?.session).toBeNull();
    expect(notices[2]?.text).toContain("in n-9 was not stopped");
    expect(interruptNotices([cancel([["n-7", "ok"]])], [pick], copy)).toEqual([]);
    expect(interruptNotices([], [pick], copy)).toEqual([]);
  });

  it("says every reason as a sentence in both languages: no code, no placeholder left, the program named as the editor does", () => {
    const outcomes = ["SESSION_ENGINE_UPDATE_REQUIRED", "AGENT_TOO_OLD", "HOST_OFFLINE", "SESSION_AUTOMATION_OFF", "SESSION_LEASED", "TIMEOUT", "SENT_UNCONFIRMED", "INTERRUPT_NO_EFFECT", "NOT_READY", "DISPATCH_FAILED", "SESSION_NOT_FOUND", "NOT_AI_CLI"];
    for (const catalog of [english, korean]) {
      const words = catalog.workflows as unknown as Messages["workflows"];
      const notices = interruptNotices([cancel(outcomes.map((outcome) => ["n-7", outcome]))], [pick], words);
      // One sentence for each reason: twelve outcomes, twelve different texts.
      expect(new Set(notices.map((notice) => notice.miss)).size).toBe(12);
      expect(new Set(notices.map((notice) => notice.text)).size).toBe(12);
      const program = words.editor.groups.agent.toLowerCase();
      for (const notice of notices) {
        expect(notice.text, notice.text).not.toMatch(/\{|\}|[A-Z]{2,}_[A-Z]/);
        expect(notice.text, notice.text).toContain("claude-work");
        expect(notice.text, notice.text).toContain("build-1");
        if (notice.miss !== "gone") expect(notice.text.toLowerCase(), notice.text).toContain(program);
      }
    }
  });
});

describe("[TC-PDWEB-525] a skip on the record of changes", () => {
  const skipped = (extra: Partial<WorkflowRunChange>): WorkflowRunChange => ({ at: iso(5), byName: "Ada", action: "skip", revision: 5, nodeId: "cmd", ...extra });
  const title = (id: string): string => id.toUpperCase();
  const branch = (_node: string, when: string): string => `<${when}>`;

  it("[TC-PDWEB-525] says the way that was chosen, in the words of the step's own line", () => {
    const ko = korean.workflows as unknown as Messages["workflows"];
    expect(changeText(skipped({ branch: "nothing" }), title, copy, branch)).toBe("Ada skipped CMD and chose “<nothing>”");
    expect(changeText(skipped({ branch: "nothing" }), title, ko, branch)).toBe("Ada 님이 CMD 단계를 건너뛰고 “<nothing>” 갈래를 골랐습니다");
    expect(changeText(skipped({}), title, copy, branch)).toBe("Ada skipped CMD");
  });

  it("[TC-PDWEB-525] a retry says the pass and the attempt it began, counted from 0 as the server does, and an older record neither", () => {
    const retried = (extra: Partial<WorkflowRunChange>): string => changeText({ ...skipped(extra), action: "retry" }, title, copy, branch);
    expect(retried({})).toBe("Ada tried CMD again");
    expect(retried({ attempt: 0 })).toBe("Ada tried CMD again\u00a0· Attempt 1");
    expect(retried({ attempt: 1, pass: 3 })).toBe("Ada tried CMD again\u00a0· Pass 3\u00a0· Attempt 2");
  });
});
