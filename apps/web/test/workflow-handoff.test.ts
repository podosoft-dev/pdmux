import { WORKFLOW_SCHEMA, type WorkflowDefinition } from "@pdmux/core";
import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { toFlowNodes } from "../src/lib/workflows/canvas-model";
import NodePalette from "../src/lib/workflows/components/node-palette.svelte";
import { indexIssues } from "../src/lib/workflows/graph";
import { nodeIcon } from "../src/lib/workflows/node-icons";
import { nodeFields, nodeSummary } from "../src/lib/workflows/node-form";
import { recoverableStep } from "../src/lib/workflows/run-changes";
import { continueOffer } from "../src/lib/workflows/run-continue";
import { engineOutputKey } from "../src/lib/workflows/engine-output-keys";
import { handoffOf, hiddenOutputKeys, statusKind, stepShownStatus } from "../src/lib/workflows/run-model";
import { statusIcon } from "../src/lib/workflows/status-icons";
import type { WorkflowRunStatus, WorkflowStepView } from "../src/lib/workflows/types";
import { runStatusLabel } from "../src/lib/workflows/wording";

vi.mock("$app/state", () => ({ page: { data: { locale: "en", messages: english } } }));

const at = { x: 0, y: 0 };

/** Pick a shell, build on it, and hand a failed build over to a person. */
const definition: WorkflowDefinition = {
  schema: WORKFLOW_SCHEMA,
  name: "Build",
  inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: at },
    { id: "pick", type: "session.pick", config: { want: "shell" }, position: at },
    { id: "build", type: "agent.prompt", name: "Build it", config: { text: "make" }, position: at },
    { id: "person", type: "handoff", config: { message: "The build stopped", localized: { de: { message: "Der Bau hielt an" } } }, position: at },
    { id: "done", type: "notify", config: { title: "Built" }, position: at },
  ],
  edges: [
    { id: "e1", from: "start", to: "pick", when: "success" },
    { id: "e2", from: "pick", to: "build", when: "success" },
    { id: "e3", from: "build", to: "person", when: "failure" },
    { id: "e4", from: "build", to: "done", when: "success" },
  ],
};

function step(nodeId: string, nodeType: string, status: WorkflowStepView["status"], output: Record<string, unknown> | null = null): WorkflowStepView {
  return {
    id: `s-${nodeId}`, nodeId, nodeType, status, attempt: 1, branch: null, code: null, message: null, output, hostId: null, waitingFor: null, deadlineAt: null,
    decision: null, started: true, cleanup: false, createdAt: "2026-12-14T00:00:00.000Z", startedAt: null, finishedAt: null,
  };
}

const SESSION = { hostId: "h1", hostLabel: "builder", backend: "tmux", sessionKey: "$3", sessionName: "work" };
const steps = [
  step("start", "trigger.manual", "succeeded"),
  step("pick", "session.pick", "succeeded", SESSION),
  step("build", "agent.prompt", "failed"),
  step("person", "handoff", "succeeded", { message: "The build stopped", localized: { de: { message: "Der Bau hielt an" } }, from: [{ nodeId: "build", when: "failure" }] }),
];
const run = { status: "handed-over" as const, steps, inputs: {}, cleanup: { status: "none" as const, deadlineAt: null } };

describe("[TC-PDWEB-151] a handed-over run has its own word, its own colour and its own way on", () => {
  it("is drawn in the attention hue with its own icon and word, in English and Korean", () => {
    // Neither the success nor the danger chip: the run ended on purpose and a person takes it on.
    expect(statusKind("handed-over")).toBe("warning");
    expect(statusKind("succeeded")).toBe("success");
    expect(statusKind("failed")).toBe("danger");
    expect(statusIcon("handed-over")).toBe(nodeIcon("handoff"));
    expect(statusIcon("handed-over")).not.toBe(statusIcon("no-such-status"));
    expect(runStatusLabel("handed-over", english.workflows)).toBe("Handed over");
    // One word per state: the step and the timeline say the same word as the run's chip, in both languages.
    for (const catalogue of [english, korean]) expect(catalogue.workflows.stepStatus["handed-over"], "the step word").toBe(catalogue.workflows.status["handed-over"]);
    expect(runStatusLabel("handed-over", korean.workflows)).toBe(korean.workflows.status["handed-over"]);
    expect(korean.workflows.status["handed-over"]).not.toBe(korean.workflows.status.failed);
    // Every run status the API answers has a word in both catalogues.
    const all: WorkflowRunStatus[] = ["pending", "queued", "running", "paused", "needs-attention", "succeeded", "failed", "cancelled", "handed-over"];
    for (const status of all) {
      expect(runStatusLabel(status, english.workflows), status).not.toBe(status);
      expect(runStatusLabel(status, korean.workflows), status).not.toBe(status);
    }
  });

  it("offers continuing from a step, and never a retry or a skip in place", () => {
    expect(recoverableStep(run, definition, steps)).toBeNull();
    expect(continueOffer(run, definition, "build")).toMatchObject({ ok: true, runs: ["build", "person", "done"] });
    // The hand-over's own step says the run's word, not "succeeded".
    expect(stepShownStatus("succeeded", "handoff")).toBe("handed-over");
    expect(stepShownStatus("succeeded", "notify")).toBe("succeeded");
    expect(stepShownStatus("failed", "handoff")).toBe("failed");
  });
});

describe("[TC-PDWEB-152] the hand-over node in the editor and on the run page", () => {
  it("says the message in the reader's language, where it came from, and the session the work was on", () => {
    expect(handoffOf(run, definition, "en")).toEqual({ nodeId: "person", message: "The build stopped", from: [{ nodeId: "build", when: "failure" }], session: { ...SESSION } });
    expect(handoffOf(run, definition, "de-DE")?.message).toBe("Der Bau hielt an");
    // A hand-over carried from an earlier run is not this run's ending; other runs have none.
    expect(handoffOf({ ...run, status: "failed" }, definition, "en")).toBeNull();
    expect(handoffOf({ ...run, steps: steps.map((entry) => (entry.nodeId === "person" ? { ...entry, carriedFromRunId: "r0" } : entry)) }, definition, "en")).toBeNull();
    // Without its definition the page still says the message and where it came from.
    expect(handoffOf(run, null, "en")).toMatchObject({ message: "The build stopped", session: null });
  });

  it("has no line out of it, is not offered between two steps, and translates only its message", () => {
    const nodes = toFlowNodes(definition, indexIssues([]), english.workflows);
    expect(nodes.find((node) => node.id === "person")?.data.end).toBe(true);
    expect(nodes.filter((node) => node.data.end).map((node) => node.id)).toEqual(["person"]);
    expect(nodeSummary(definition.nodes[3]!, english.workflows, "de")).toBe("Der Bau hielt an");
    expect(nodeFields("handoff").map((field) => [field.name, field.widget])).toEqual([["message", "textarea"], ["localized", "localized"]]);

    const offered = (props: Record<string, unknown>): string[] =>
      [...render(NodePalette, { props: { onPick: () => undefined, ...props } }).body.matchAll(/data-node-type="([^"]+)"/g)].map((match) => match[1]!);
    expect(offered({})).toContain("handoff");
    expect(offered({ triggers: false, ends: false })).not.toContain("handoff");
    expect(english.workflows.nodeTypes.handoff.label).toBe("Hand over to a person");
    expect(korean.workflows.nodeTypes.handoff.label.length).toBeGreaterThan(0);
  });
});

describe("[TC-PDWEB-151] a hand-over's detail does not repeat what the page says", () => {
  it("hides the raw `from` and the message for a hand-over, and nothing for other steps", () => {
    expect(hiddenOutputKeys("handoff")).toEqual(["message"]);
    expect([engineOutputKey("handoff", "from"), engineOutputKey("host.exec", "from")]).toEqual([true, false]);
    expect(hiddenOutputKeys("host.exec")).toEqual([]);
  });
});
