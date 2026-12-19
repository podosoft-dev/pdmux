import { WORKFLOW_SCHEMA, type GridCell, type WorkflowDefinition } from "@pdmux/core";
import { ApiError } from "@podosoft/podokit-api-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { FleetEvents } from "../src/lib/dashboard/fleet-events";
import { terminalWindowUrl } from "../src/lib/dashboard/terminal-window";
import { toFlowEdges, toFlowNodes } from "../src/lib/workflows/canvas-model";
import { indexIssues } from "../src/lib/workflows/graph";
import {
  approvalOfStep,
  approvalShown,
  approvalTimeText,
  approvalWaitNotes,
  claimLines,
  currentSteps,
  decisionText,
  findSessionPane,
  formatElapsed,
  grantedOf,
  grantedText,
  nodeStates,
  optionGrantText,
  runSession,
  saidKeys,
  sessionOfNode,
  sessionSlotTarget,
  stepElapsedMs,
  timeline,
} from "../src/lib/workflows/run-model";
import type { GrantSessionView, WorkflowStepView } from "../src/lib/workflows/types";
import { answeredBy, workflowError } from "../src/lib/workflows/wording";

const at = { x: 0, y: 0 };
const T0 = Date.parse("2026-12-09T10:00:00.000Z");
const iso = (seconds: number): string => new Date(T0 + seconds * 1000).toISOString();

const definition: WorkflowDefinition = {
  schema: WORKFLOW_SCHEMA,
  name: "run",
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: at },
    { id: "pick", type: "session.pick", config: { want: "shell" }, position: at },
    { id: "screen", type: "session.screen", config: {}, position: at },
    { id: "review", type: "approval", config: { title: "Ship it?", options: [{ id: "done", label: "Looks good" }, { id: "redo", label: "" }] }, position: at },
    { id: "exec", type: "host.exec", config: { command: "true" }, position: at },
  ],
  edges: [
    { id: "e1", from: "start", to: "pick", when: "success" },
    { id: "e2", from: "pick", to: "screen", when: "success" },
    { id: "e3", from: "screen", to: "review", when: "success" },
    { id: "e4", from: "review", to: "exec", when: "done" },
    { id: "e5", from: "review", to: "exec", when: "redo" },
    { id: "e6", from: "review", to: "exec", when: "failure" },
  ],
};

function step(partial: Partial<WorkflowStepView> & Pick<WorkflowStepView, "id" | "nodeId" | "nodeType" | "status">): WorkflowStepView {
  return {
    attempt: 1, branch: null, code: null, message: null, output: null, hostId: null, waitingFor: null, deadlineAt: null, decision: null,
    createdAt: iso(0), startedAt: null, finishedAt: null,
    ...partial,
  };
}

const pickOutput = { hostId: "h1", hostLabel: "lab", backend: "native", sessionKey: "sid-1", sessionName: "work", leaseId: "l1" };
const steps: WorkflowStepView[] = [
  step({ id: "s1", nodeId: "start", nodeType: "trigger.manual", status: "succeeded", createdAt: iso(0), startedAt: iso(0), finishedAt: iso(0) }),
  step({ id: "s2", nodeId: "pick", nodeType: "session.pick", status: "succeeded", createdAt: iso(1), startedAt: iso(1), finishedAt: iso(3), output: pickOutput }),
  step({ id: "s3", nodeId: "screen", nodeType: "session.screen", status: "succeeded", createdAt: iso(3), startedAt: iso(3), finishedAt: iso(4) }),
  step({
    id: "s4", nodeId: "review", nodeType: "approval", status: "waiting", waitingFor: "approval", createdAt: iso(4), startedAt: iso(4),
    output: { title: "Ship it?", message: "Read the screen first", options: [{ id: "done", label: "Looks good" }] },
  }),
];
const run = { id: "r1", workflowId: "w1", workflowName: "Nightly" };

describe("[TC-PDFLOW-015] a run read for its screen", () => {
  it("marks each reached node with its newest step, and leaves the unreached ones out", () => {
    const retried = [...steps, step({ id: "s5", nodeId: "screen", nodeType: "session.screen", status: "running", attempt: 2, createdAt: iso(5), startedAt: iso(5) })];
    const states = nodeStates(retried, T0 + 65_000);
    expect(states.get("screen")).toEqual({ status: "running", elapsedMs: 60_000, attempt: 2 });
    expect(states.get("review")?.status).toBe("waiting");
    expect(states.has("exec")).toBe(false);
    expect(currentSteps(retried).map((entry) => entry.nodeId)).toEqual(["review", "screen"]);
  });

  it("[TC-PDAUTO-435] stops the clock of a step left for a person where its run ended, on its line and on the graph", () => {
    const left = step({ id: "l", nodeId: "exec", nodeType: "host.exec", status: "needs-attention", createdAt: iso(0), startedAt: iso(10) });
    expect(stepElapsedMs(left, T0 + 999_000, iso(17))).toBe(7_000);
    expect(nodeStates([left], T0 + 999_000, iso(17)).get("exec")?.elapsedMs).toBe(7_000);
    // While the run waits for that person it goes on, and a step that is still being stopped outlives its run.
    expect(stepElapsedMs(left, T0 + 34_000, null)).toBe(24_000);
    expect(stepElapsedMs({ ...left, status: "waiting" }, T0 + 34_000, iso(17))).toBe(24_000);
  });

  it("times a finished step by its own clock and a waiting one by now", () => {
    expect(stepElapsedMs(steps[1]!, T0 + 999_000)).toBe(2_000);
    expect(stepElapsedMs(steps[3]!, T0 + 34_000)).toBe(30_000);
    // A step not started yet counts from when it was queued: that is how long it held the run up.
    expect(stepElapsedMs(step({ id: "q", nodeId: "exec", nodeType: "host.exec", status: "queued", createdAt: iso(10) }), T0 + 20_000)).toBe(10_000);
    expect(stepElapsedMs(step({ id: "x", nodeId: "exec", nodeType: "host.exec", status: "skipped", createdAt: iso(10) }), T0 + 20_000)).toBeNull();
    expect(formatElapsed(42_400, english.workflows.elapsed)).toBe("42s");
    expect(formatElapsed(185_000, english.workflows.elapsed)).toBe("3m 05s");
    expect(formatElapsed(7_380_000, korean.workflows.elapsed)).toBe("2시간 03분");
  });

  it("bounds the timeline to its newest steps and counts the rest", () => {
    const many = Array.from({ length: 130 }, (_, index) => step({ id: `m${index}`, nodeId: "exec", nodeType: "host.exec", status: "succeeded" }));
    const view = timeline(many);
    expect(view.entries).toHaveLength(100);
    expect(view.dropped).toBe(30);
    expect(view.entries[0]?.id).toBe("m30");
    expect(timeline(steps)).toEqual({ entries: steps, dropped: 0 });
  });

  it("reads a waiting approval off its step, and nothing off an answered one", () => {
    const approval = approvalOfStep(steps[3]!, run);
    expect(approval).toMatchObject({ stepId: "s4", runId: "r1", kind: "step", title: "Ship it?", message: "Read the screen first", options: [{ id: "done", label: "Looks good" }] });
    expect(approvalOfStep({ ...steps[3]!, decision: { option: "done", byName: "a", at: iso(9) } }, run)).toBeNull();
    expect(approvalOfStep(steps[2]!, run)).toBeNull();
  });

  it("finds the session a session node works on through its pick, and none for a host command", () => {
    expect(sessionOfNode(definition, steps, "screen")).toEqual({ hostId: "h1", hostLabel: "lab", backend: "native", sessionKey: "sid-1", sessionName: "work" });
    expect(sessionOfNode(definition, steps, "pick")?.sessionKey).toBe("sid-1");
    expect(sessionOfNode(definition, steps, "exec")).toBeNull();
    expect(sessionOfNode(definition, steps.slice(0, 1), "screen")).toBeNull();
    expect(runSession(steps)?.sessionName).toBe("work");
  });

  it("reaches the session from the dashboard: the cell that shows it, or a new one with the picker's target", () => {
    const session = sessionOfNode(definition, steps, "screen")!;
    const target = sessionSlotTarget(session);
    expect(target).toEqual({ hostId: "h1", kind: "attach", session: "work", backend: "native", sessionId: "sid-1" });
    const slots: GridCell[] = [
      { id: "a", hostId: "h1", kind: "shell", session: null },
      null,
      { id: "b", hostId: "h1", kind: "attach", session: "other", backend: "native", sessionId: "sid-1" },
    ];
    expect(findSessionPane(slots, session)).toBe(2);
    expect(findSessionPane([{ id: "c", hostId: "h1", kind: "attach", session: "work", backend: "native" }], session)).toBe(0);
    expect(findSessionPane([{ id: "d", hostId: "h2", kind: "attach", session: "work", backend: "native", sessionId: "sid-1" }], session)).toBe(-1);
    expect(terminalWindowUrl(target)).toBe("/terminal?host=h1&kind=attach&session=work&backend=native&sessionId=sid-1");
    const tmux = sessionSlotTarget({ ...session, backend: "tmux", sessionKey: "$3" });
    expect(tmux).toMatchObject({ backend: "tmux", tmuxId: "$3" });
    expect(tmux).not.toHaveProperty("sessionId");
  });

  it("draws a reached node with its status and time, and an approval's branch by its option's label", () => {
    const nodes = toFlowNodes(definition, indexIssues([]), english.workflows, [], new Map([["review", { status: "waiting", elapsed: "30s" }]]));
    expect(nodes.find((node) => node.id === "review")?.data).toMatchObject({ run: true, status: "waiting", elapsed: "30s" });
    expect(nodes.find((node) => node.id === "exec")?.data).toMatchObject({ run: true });
    expect(nodes.find((node) => node.id === "exec")?.data.status).toBeUndefined();
    const edges = toFlowEdges(definition, indexIssues([]), korean.workflows);
    expect(edges.find((edge) => edge.id === "e4")?.data?.label).toBe("Looks good");
    // No label of its own: the id, rather than an empty chip.
    expect(edges.find((edge) => edge.id === "e5")?.data?.label).toBe("redo");
    expect(edges.find((edge) => edge.id === "e6")?.data?.label).toBe("실패하면");
    expect(edges.find((edge) => edge.id === "e4")?.data?.conditions).toEqual([
      { id: "success", label: "성공하면" }, { id: "failure", label: "실패하면" }, { id: "done", label: "Looks good" }, { id: "redo", label: "redo" },
    ]);
  });
});

class TestDocument extends EventTarget {
  visibilityState = "visible";
}
class TestSource {
  static instances: TestSource[] = [];
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  constructor(readonly url: string) { TestSource.instances.push(this); }
  close(): void {}
  send(data: string): void { this.onmessage?.({ data } as MessageEvent<string>); }
}

afterEach((): void => { vi.unstubAllGlobals(); TestSource.instances = []; });

describe("[TC-PDFLOW-015] a run screen is told when workflows move", () => {
  it("calls the workflows listener on the invalidation and on (re)connection, and refreshes no hosts for it", () => {
    vi.stubGlobal("document", new TestDocument());
    vi.stubGlobal("EventSource", TestSource);
    const refresh = vi.fn(async (): Promise<void> => {});
    const workflows = vi.fn();
    const events = new FleetEvents(refresh, async (): Promise<void> => {}, { workflows });
    events.start();
    const source = TestSource.instances[0]!;
    source.send('{"type":"workflows.changed"}');
    expect(workflows).toHaveBeenCalledTimes(1);
    expect(refresh).not.toHaveBeenCalled();
    source.send('{"type":"ready"}');
    source.send('{"type":"resync"}');
    source.send('{"type":"heartbeat"}');
    expect(workflows).toHaveBeenCalledTimes(3);
    events.stop();
  });
});

describe("[TC-PDFLOW-031] an answer says who gave it, and through which key when a key did", () => {
  const byPerson = { option: "Looks good", byName: "Dana", at: iso(9) };
  const byKey = { ...byPerson, via: { kind: "mcp" as const, keyId: "key-1", keyName: "release bot" } };
  const byTelegram = { ...byPerson, via: { kind: "telegram" as const } };
  const byLink = { ...byPerson, via: { kind: "link" as const } };

  it("names the person, and the key after them when the answer came over MCP", () => {
    expect(decisionText(byPerson, english.workflows.runView)).toBe("Answered “Looks good” by Dana");
    expect(decisionText(byKey, english.workflows.runView)).toBe("Answered “Looks good” by Dana with the key “release bot”");
    expect(decisionText(byKey, korean.workflows.runView)).toBe("Dana 님이 「Looks good」(으)로 답함 (키: release bot)");
  });

  it("fills every placeholder in both languages", () => {
    for (const catalog of [english, korean]) {
      for (const decision of [byKey, byTelegram, byLink]) expect(decisionText(decision, catalog.workflows.runView)).not.toMatch(/\{\w+\}/);
    }
  });

  it("[TC-PDFLOW-031] names the option the person read, not the branch's id", () => {
    const decided = { option: "go", byName: "Dana", at: iso(9) };
    const output = { title: "Ship?", options: [{ id: "go", label: "Ship it" }, { id: "stop", label: "Hold" }] };
    expect(decisionText(decided, english.workflows.runView, output)).toBe("Answered “Ship it” by Dana");
    expect(decisionText(decided, korean.workflows.runView, output)).toBe("Dana 님이 「Ship it」(으)로 답함");
    // An option the approval no longer lists still says something true.
    expect(decisionText({ ...decided, option: "gone" }, english.workflows.runView, output)).toBe("Answered “gone” by Dana");
  });

  it("[TC-PDFLOW-040] says when the answer came from a notification's button", () => {
    expect(decisionText(byTelegram, english.workflows.runView)).toBe("Answered “Looks good” by Dana in Telegram");
    expect(decisionText(byLink, english.workflows.runView)).toBe("Answered “Looks good” by Dana from a notification link");
    expect(decisionText(byTelegram, korean.workflows.runView)).toBe("Dana 님이 텔레그램에서 「Looks good」(으)로 답함");
  });

  it("[TC-PDFLOW-041] names who answered first when an answer comes too late", () => {
    const late = new ApiError("APPROVAL_DECIDED", "Already answered", 409, {
      decision: { option: "go", label: "Ship it", byName: "Dana", at: iso(9), via: { kind: "telegram" } },
    });
    expect(answeredBy(late)).toEqual({ name: "Dana", option: "Ship it" });
    expect(workflowError(late, english.workflows)).toBe("Dana already answered “Ship it”.");
    expect(workflowError(late, korean.workflows)).toBe("Dana 님이 이미 「Ship it」(으)로 답했습니다.");
    // Without who, the code still says something true.
    expect(workflowError(new ApiError("APPROVAL_DECIDED", "x", 409), english.workflows)).toBe("Someone already answered this approval.");
    expect(answeredBy(new ApiError("APPROVAL_CLOSED", "x", 409))).toBeNull();
  });
});

describe("[TC-PDFLOW-014] Korean edge and state words read as sentences", () => {
  it("says what an idle or waiting CLI means instead of a bare verb", () => {
    expect(korean.workflows.conditions.idle).toBe("유휴 상태가 되면");
    expect(korean.workflows.conditions.waiting).toBe("입력을 기다리면");
    expect(korean.workflows.values.want.idle).not.toContain("쉬");
  });
});

describe("[TC-PDFLOW-042] an approval in the reader's language", () => {
  it("names the graph's branches and the approval's card in the reader's language", () => {
    const graph = {
      schema: WORKFLOW_SCHEMA,
      name: "Ship",
      inputs: [],
      nodes: [
        { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
        {
          id: "ask",
          type: "approval",
          config: {
            title: "Ship v2?",
            localized: { ko: { title: "v2 를 배포할까요?" } },
            options: [{ id: "go", label: "Ship it", labels: { ko: "배포" } }, { id: "stop", label: "Hold" }],
          },
          position: { x: 0, y: 100 },
        },
        { id: "done", type: "notify", config: { title: "shipped" }, position: { x: 0, y: 200 } },
        { id: "held", type: "notify", config: { title: "held" }, position: { x: 200, y: 200 } },
      ],
      edges: [
        { id: "e1", from: "start", to: "ask", when: "success" },
        { id: "e2", from: "ask", to: "done", when: "go" },
        { id: "e3", from: "ask", to: "held", when: "stop" },
      ],
    } as unknown as WorkflowDefinition;
    const inKorean = toFlowEdges(graph, indexIssues([]), korean.workflows, [], "ko");
    expect(inKorean.find((edge) => edge.id === "e2")?.data?.label).toBe("배포");
    expect(inKorean.find((edge) => edge.id === "e3")?.data?.label).toBe("Hold");
    expect(inKorean.find((edge) => edge.id === "e2")?.data?.conditions).toContainEqual({ id: "go", label: "배포" });
    expect(toFlowEdges(graph, indexIssues([]), english.workflows, [], "en").find((edge) => edge.id === "e2")?.data?.label).toBe("Ship it");
    expect(toFlowNodes(graph, indexIssues([]), korean.workflows, [], undefined, "ko").find((node) => node.id === "ask")?.data.summary).toBe("v2 를 배포할까요?");
    expect(toFlowNodes(graph, indexIssues([]), english.workflows, [], undefined, "en").find((node) => node.id === "ask")?.data.summary).toBe("Ship v2?");
  });

  const step = {
    id: "s1",
    nodeId: "ask",
    status: "waiting",
    waitingFor: "approval",
    decision: null,
    createdAt: "2026-12-12T00:00:00.000Z",
    deadlineAt: null,
    output: {
      title: "Ship v2?",
      message: "Checks passed",
      localized: { ko: { title: "v2 내보낼까요?", message: "검사를 통과했습니다" } },
      options: [{ id: "go", label: "Ship it", labels: { ko: "내보내기" } }, { id: "stop", label: "Hold" }],
    },
  } as unknown as WorkflowStepView;
  const run = { id: "r1", workflowId: "w1", workflowName: "Deploy" };

  it("draws the card in Korean where the author wrote Korean, and in the author's words where not", () => {
    const approval = approvalOfStep(step, run);
    expect(approval).not.toBeNull();
    if (!approval) return;
    expect(approvalShown(approval, "ko", korean.workflows.approval)).toEqual({
      title: "v2 내보낼까요?",
      message: "검사를 통과했습니다",
      options: [{ id: "go", label: "내보내기" }, { id: "stop", label: "Hold" }],
    });
    expect(approvalShown(approval, "en", english.workflows.approval)).toEqual({
      title: "Ship v2?",
      message: "Checks passed",
      options: [{ id: "go", label: "Ship it" }, { id: "stop", label: "Hold" }],
    });
  });

  it("says pdmux's own start approval in the reader's language, not the engine's English", () => {
    const start = {
      kind: "start" as const,
      title: "Start Deploy?",
      message: "A webhook wants to start this workflow.",
      trigger: "webhook",
      workflowName: "Deploy",
      options: [{ id: "approve", label: "Start" }, { id: "reject", label: "Do not start" }],
    };
    expect(approvalShown(start, "ko", korean.workflows.approval)).toEqual({
      title: "Deploy 워크플로를 시작할까요?",
      message: "웹훅이 이 워크플로를 시작하려고 합니다.",
      options: [{ id: "approve", label: "시작" }, { id: "reject", label: "시작하지 않음" }],
    });
    // A start approval recorded before the engine kept its trigger still says what it asked.
    const { trigger: _trigger, ...older } = start;
    void _trigger;
    expect(approvalShown(older, "ko", korean.workflows.approval).message).toBe("A webhook wants to start this workflow.");
  });

  it("names the answer in the reader's language in the run's record and in a late answer's refusal", () => {
    const decided = { option: "go", byName: "Dana", at: "2026-12-12T00:01:00.000Z" };
    expect(decisionText(decided, korean.workflows.runView, step.output, "ko-KR", korean.workflows.approval)).toBe("Dana 님이 「내보내기」(으)로 답함");
    expect(decisionText(decided, english.workflows.runView, step.output, "en", english.workflows.approval)).toBe("Answered “Ship it” by Dana");
    const late = new ApiError("APPROVAL_DECIDED", "Already answered", 409, {
      decision: { option: "go", label: "Ship it", labels: { ko: "내보내기" }, byName: "Dana", at: decided.at },
    });
    expect(answeredBy(late, "ko")).toEqual({ name: "Dana", option: "내보내기" });
    expect(workflowError(late, korean.workflows, "ko")).toBe("Dana 님이 이미 「내보내기」(으)로 답했습니다.");
    expect(answeredBy(late, "en")).toEqual({ name: "Dana", option: "Ship it" });
  });
});

describe("[TC-PDWEB-185] an approval card says, in words, what an answer grants and to which session", () => {
  const grantsTo = { hostId: "h1", hostLabel: "build-1", backend: "tmux", sessionKey: "$1", sessionName: "w1" };
  const waiting = step({
    id: "s-ask", nodeId: "review", nodeType: "approval", status: "waiting", waitingFor: "approval",
    output: { title: "Push?", message: "", options: [{ id: "ship", label: "Ship", grants: ["push-main", "deploy"] }, { id: "stop", label: "Hold" }], grantsTo },
  });
  const run = { id: "r1", workflowId: "w1", workflowName: "Flow" };

  it("[TC-PDWEB-185] reads the grants and their session from the waiting step, and keeps them on the shown answers", () => {
    const approval = approvalOfStep(waiting, run);
    expect(approval?.options).toEqual([{ id: "ship", label: "Ship", grants: ["push-main", "deploy"] }, { id: "stop", label: "Hold" }]);
    expect(approval?.grantsTo).toEqual(grantsTo);
    const shown = approvalShown(approval as NonNullable<typeof approval>, "en", english.workflows.approval);
    expect(shown.options.map((option) => [option.id, option.grants])).toEqual([["ship", ["push-main", "deploy"]], ["stop", undefined]]);
  });

  it("[TC-PDWEB-185] one sentence per answer that grants, in English and in plain Korean", () => {
    const option = { label: "Ship", grants: ["push-main", "deploy"] };
    expect(optionGrantText(option, grantsTo as GrantSessionView, english.workflows.approval)).toBe("Choosing “Ship” grants push-main, deploy to the session w1 on build-1.");
    expect(optionGrantText(option, grantsTo as GrantSessionView, korean.workflows.approval)).toBe("「Ship」 답을 고르면 build-1의 w1 세션에 push-main, deploy 권한을 줍니다.");
    // Before the run holds a lease the card can name.
    expect(optionGrantText(option, undefined, english.workflows.approval)).toBe("Choosing “Ship” grants push-main, deploy to the session this run holds.");
  });

  it("[TC-PDWEB-185] grant names that are not names are not drawn", () => {
    const odd = step({ ...waiting, output: { ...waiting.output, options: [{ id: "ship", label: "Ship", grants: [7, "", "deploy"] }], grantsTo: { hostId: 3 } } });
    const approval = approvalOfStep(odd, run);
    expect(approval?.options[0]?.grants).toEqual(["deploy"]);
    expect(approval?.grantsTo).toBeUndefined();
  });
});

describe("[TC-PDWEB-186] the run's record says which permission was granted and to which session, as a sentence", () => {
  const session = { hostId: "h1", hostLabel: "build-1", backend: "native", sessionKey: "sid-1", sessionName: "work" };

  it("[TC-PDWEB-186] reads what an answered approval granted, and nothing from a step that granted nothing", () => {
    expect(grantedOf({ granted: { names: ["deploy"], session } })).toEqual({ names: ["deploy"], session });
    expect(grantedOf({ granted: null })).toBeNull();
    expect(grantedOf({ granted: { names: [], session } })).toBeNull();
    expect(grantedOf(null)).toBeNull();
  });

  it("[TC-PDWEB-186] says it in English and in plain Korean", () => {
    const granted = { names: ["push-main", "deploy"], session: session as GrantSessionView };
    expect(grantedText(granted, english.workflows.approval)).toBe("Granted push-main, deploy to the session work on build-1, until the run lets go of it.");
    expect(grantedText(granted, korean.workflows.approval)).toBe("build-1의 work 세션에 push-main, deploy 권한을 주었습니다. 실행이 세션을 놓으면 권한도 끝납니다.");
  });
});

describe("[TC-PDWEB-221] an approval card says quietly until when it waits and how many reminders went out", () => {
  const run = { id: "r1", workflowId: "w1", workflowName: "Flow" };
  const time = (value: string): string => `<${value}>`;
  const timed = step({
    id: "s-ask", nodeId: "review", nodeType: "approval", status: "waiting", waitingFor: "approval", deadlineAt: "2026-12-14T12:00:00.000Z",
    output: { title: "Ship?", message: "", options: [{ id: "go", label: "Ship" }], timeLimit: true, reminders: { sent: 2, of: 3, lastAt: "2026-12-14T11:00:00.000Z" } },
  });

  it("[TC-PDWEB-221] reads the time limit and the reminders from the waiting step", () => {
    const approval = approvalOfStep(timed, run);
    expect(approval).toMatchObject({ timeLimit: true, reminders: { sent: 2, of: 3 }, deadlineAt: "2026-12-14T12:00:00.000Z" });
    const plain = approvalOfStep(step({ ...timed, output: { title: "Ship?", message: "", options: [{ id: "go", label: "Ship" }] } }), run);
    expect(plain).not.toHaveProperty("timeLimit");
    expect(plain).not.toHaveProperty("reminders");
    // A record that is not one is not drawn.
    expect(approvalOfStep(step({ ...timed, output: { ...timed.output, reminders: { sent: "2", of: 3 } } }), run)).not.toHaveProperty("reminders");
  });

  it("[TC-PDWEB-221] waits until, with a time limit; expires, without; reminders once one went out", () => {
    const approval = approvalOfStep(timed, run) as NonNullable<ReturnType<typeof approvalOfStep>>;
    expect(approvalWaitNotes(approval, english.workflows.approval, time)).toEqual(["Waits for an answer until <2026-12-14T12:00:00.000Z>", "Sent 2 of 3 reminders"]);
    expect(approvalWaitNotes(approval, korean.workflows.approval, time)).toEqual(["<2026-12-14T12:00:00.000Z>까지 답을 기다립니다", "다시 알림을 3번 가운데 2번 보냈습니다"]);
    expect(approvalWaitNotes({ ...approval, timeLimit: undefined, reminders: { sent: 0, of: 3 } }, english.workflows.approval, time)).toEqual(["Expires <2026-12-14T12:00:00.000Z>"]);
    expect(approvalWaitNotes({ deadlineAt: null }, english.workflows.approval, time)).toEqual([]);
  });
});

describe("[TC-PDWEB-222] the run's record says an approval reminded and ran out of time, as sentences", () => {
  it("[TC-PDWEB-222] in English and in plain Korean, and nothing for an approval that did neither", () => {
    const output = { reminders: { sent: 3, of: 3 }, timedOut: true };
    expect(approvalTimeText(output, english.workflows.approval)).toEqual({ reminded: "Sent 3 of 3 reminders", timedOut: "Nobody answered within the time limit, so no answer was chosen." });
    expect(approvalTimeText(output, korean.workflows.approval)).toEqual({ reminded: "다시 알림을 3번 가운데 3번 보냈습니다", timedOut: "정한 시간 안에 아무도 답하지 않아서 아무 답도 고르지 않았습니다." });
    expect(approvalTimeText({ decision: "go", reminders: { sent: 0, of: 2 } }, english.workflows.approval)).toEqual({ reminded: null, timedOut: null });
    expect(approvalTimeText(null, english.workflows.approval)).toEqual({ reminded: null, timedOut: null });
  });

  it("[TC-PDWEB-222] a late answer says the approval ran out of time", () => {
    const late = new ApiError("APPROVAL_TIMED_OUT", "Nobody answered", 409);
    expect(workflowError(late, english.workflows, "en")).toBe("Nobody answered within this approval's time limit, so it takes no answer now.");
    expect(workflowError(late, korean.workflows, "ko")).toBe("정한 시간 안에 아무도 답하지 않아서 이제는 답할 수 없습니다.");
  });
});

describe("[TC-PDWEB-243] a claim step's record says what it claimed, released and overlaps, as sentences", () => {
  const en = english.workflows;
  const ko = korean.workflows;
  const overlap = (n: number) => ({ claimId: `c${n}`, repo: "acme/app", issue: n === 1 ? "PD-3" : null, branch: null, stage: "plan", session: `w${n}`, host: "build-2", pairs: [], truncated: false });

  it("[TC-PDWEB-243] names the claim, each overlap, and the ones it leaves out", () => {
    const set = { claimId: "c0", repo: "acme/app", issue: "PD-7", branch: "fix/sort", paths: ["src/**"], stage: "implement", created: true, changed: true, adopted: false, overlaps: [overlap(1), overlap(2), overlap(3)], overlapCount: 12 };
    expect(claimLines("claim.set", set, en.claimRun, en.values.stage)).toEqual([
      "Claimed acme/app for this session: PD-7, fix/sort, Implementing.",
      "Overlaps with w1 on build-2 in acme/app: PD-3, Planning.",
      "Overlaps with w2 on build-2 in acme/app: Planning.",
      "Overlaps with w3 on build-2 in acme/app: Planning.",
      "Overlapping claims not listed here: 9.",
    ]);
    // The timeline names fewer, and counts the rest.
    expect(claimLines("claim.set", set, en.claimRun, en.values.stage, 1).slice(1)).toEqual(["Overlaps with w1 on build-2 in acme/app: PD-3, Planning.", "Overlapping claims not listed here: 11."]);
    expect(claimLines("claim.set", set, ko.claimRun, ko.values.stage, 1)).toEqual([
      "이 세션이 acme/app 저장소에서 하는 작업을 알렸습니다: PD-7, fix/sort, 구현.",
      "acme/app 저장소에서 build-2의 w1 세션과 겹칩니다: PD-3, 계획.",
      "여기 나오지 않은 겹치는 맡은 작업: 11개.",
    ]);
    expect(claimLines("claim.set", { ...set, adopted: true, overlaps: [], overlapCount: 0 }, en.claimRun, en.values.stage)).toEqual([
      "Updated the claim this session already had on acme/app: PD-7, fix/sort, Implementing. The run did not set it, so it stays when the run ends.",
      "No other claim overlaps.",
    ]);
  });

  it("[TC-PDWEB-243] a check says what the session holds when it names no repository, and a release what it let go", () => {
    expect(claimLines("claim.check", { repo: null, claims: [{ repo: "acme/app" }, { repo: "acme/web" }], overlaps: [], overlapCount: 0 }, en.claimRun, en.values.stage)).toEqual(["This session's claims: acme/app, acme/web.", "No other claim overlaps."]);
    expect(claimLines("claim.check", { repo: null, claims: [], overlaps: [], overlapCount: 0 }, ko.claimRun, ko.values.stage)).toEqual(["이 세션이 맡은 작업이 없습니다.", "겹치는 다른 맡은 작업이 없습니다."]);
    expect(claimLines("claim.check", { repo: "acme/app", claims: [], overlaps: [overlap(4)], overlapCount: 1 }, en.claimRun, en.values.stage)).toEqual(["Overlaps with w4 on build-2 in acme/app: Planning."]);
    expect(claimLines("claim.release", { released: [{ claimId: "c0", repo: "acme/app" }], kept: 2 }, en.claimRun, en.values.stage)).toEqual(["Released the run's claim on acme/app.", "Claims the run did not set, left as they were: 2."]);
    expect(claimLines("claim.release", { released: [], kept: 0 }, ko.claimRun, ko.values.stage)).toEqual(["이 실행이 여기에 알린 작업이 없어 해제할 것이 없었습니다."]);
    // Other steps, and a step that has no output yet, say nothing here.
    expect(claimLines("notify", { repo: "x", overlaps: [] }, en.claimRun, en.values.stage)).toEqual([]);
    expect(claimLines("claim.set", null, en.claimRun, en.values.stage)).toEqual([]);
  });

  it("[TC-PDWEB-243] the detail does not list again as JSON what the sentences say", () => {
    expect([...saidKeys("claim.set")].sort()).toEqual(["claims", "overlaps", "released"]);
    expect(saidKeys("claim.release").has("released")).toBe(true);
    expect(saidKeys("http.request").size).toBe(0);
  });
});

describe("[TC-PDFLOW-672] an answer given with a key over the REST API names the key, as one over MCP does", () => {
  it("says which key answered in both languages", () => {
    const byApiKey = { option: "go", byId: "u1", byName: "Dana", at: "2026-12-15T08:00:00.000Z", via: { kind: "api" as const, keyId: "key-1", keyName: "release bot" } };
    expect(decisionText(byApiKey, english.workflows.runView)).toBe("Answered “go” by Dana with the key “release bot”");
    expect(decisionText(byApiKey, korean.workflows.runView)).toBe("Dana 님이 「go」(으)로 답함 (키: release bot)");
  });
});
