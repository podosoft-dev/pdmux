import { execOutcomeWarnings, parseWorkflow, WORKFLOW_SCHEMA, type WorkflowDefinition } from "@pdmux/core";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { toFlowNodes } from "../src/lib/workflows/canvas-model";
import { canAddOutcome, exitFromText, exitText, moved, newOutcome, newValueName, outcomeIssues, outcomeRowsOf, valueEntries, withValues, withWhen } from "../src/lib/workflows/exec-outcomes";
import { indexIssues } from "../src/lib/workflows/graph";
import { edgeConditionLabel, fieldMessages, nodeFields } from "../src/lib/workflows/node-form";
import { taskOutcomeText } from "../src/lib/workflows/task-view";

vi.mock("$app/state", () => ({ page: { data: { locale: "en", messages: english } } }));

const at = { x: 0, y: 0 };

function flow(outcomes: unknown, edges: string[] = ["a", "b"]): WorkflowDefinition {
  return {
    schema: WORKFLOW_SCHEMA,
    name: "Probe",
    inputs: [],
    nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: at },
      { id: "probe", type: "host.exec", config: { command: "check", outcomes }, position: at },
      { id: "a", type: "notify", config: { title: "A", message: "{{ nodes.probe.output.outcome }}" }, position: at },
      { id: "b", type: "notify", config: { title: "B", message: "b" }, position: at },
    ],
    edges: [
      { id: "e0", from: "start", to: "probe", when: "success" },
      ...edges.map((name, index) => ({ id: `e${index + 1}`, from: "probe", to: name, when: name === "a" ? "stale" : "success" })),
    ],
  } as unknown as WorkflowDefinition;
}

describe("[TC-PDWEB-273] the panel's rows read and write the record the parser reads", () => {
  it("turns what is typed in the exit box into a number, a list or nothing, and keeps a word for the parser to refuse", () => {
    expect(exitFromText("")).toBeUndefined();
    expect(exitFromText("2")).toBe(2);
    expect(exitFromText("2, 3 4")).toEqual([2, 3, 4]);
    expect(exitFromText("two")).toEqual(["two"]);
    expect(exitText({ when: { exit: [2, 3] } })).toBe("2, 3");
    expect(exitText({ when: { exit: 7 } })).toBe("7");
    expect(exitText({ when: {} })).toBe("");
  });

  it("keeps `when` an object, drops an emptied part and an emptied value list", () => {
    expect(withWhen({ name: "a", when: { exit: 2, match: "x" } }, "match", "")).toEqual({ name: "a", when: { exit: 2 } });
    expect(withWhen({ name: "a" }, "exit", 4)).toEqual({ name: "a", when: { exit: 4 } });
    expect(withValues({ name: "a", set: { t: "x" } }, [])).toEqual({ name: "a" });
    expect(valueEntries({ set: { t: "x", u: "y" } })).toEqual([["t", "x"], ["u", "y"]]);
    expect(newValueName([["value1", ""]])).toBe("value2");
  });

  it("names a new outcome by a free name and stops adding at 8", () => {
    const rows = [{ name: "outcome2", when: { exit: 1 } }];
    expect(newOutcome(rows).name).toBe("outcome3");
    expect(canAddOutcome(Array.from({ length: 7 }, () => ({})))).toBe(true);
    expect(canAddOutcome(Array.from({ length: 8 }, () => ({})))).toBe(false);
    expect(outcomeRowsOf("nope")).toEqual([]);
  });

  it("moves a row one place and leaves the ends where they are", () => {
    expect(moved(["a", "b", "c"], 1, -1)).toEqual(["b", "a", "c"]);
    expect(moved(["a", "b", "c"], 1, 1)).toEqual(["a", "c", "b"]);
    expect(moved(["a", "b", "c"], 0, -1)).toEqual(["a", "b", "c"]);
    expect(moved(["a", "b", "c"], 2, 1)).toEqual(["a", "b", "c"]);
  });
});

describe("[TC-PDWEB-274] a problem is shown on the row and the box it names, in both languages", () => {
  const bad = [
    { name: "stale", when: { exit: 2 } },
    { name: "stale", when: { exit: 300 } },
    { name: "success", when: { match: "(a+)+" } },
    { name: "empty", when: {} },
    { name: "Bad Name", when: { exit: 1 } },
  ];

  it("files each problem under its outcome and part", () => {
    const parsed = parseWorkflow(flow(bad));
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    const issues = parsed.issues;
    expect(outcomeIssues(issues, 1).map((issue) => `${issue.part}:${issue.code}`)).toEqual(expect.arrayContaining(["name:EXEC_OUTCOME_DUPLICATE", "exit:EXEC_OUTCOME_EXIT"]));
    expect(outcomeIssues(issues, 2).map((issue) => `${issue.part}:${issue.code}`)).toEqual(expect.arrayContaining(["name:EXEC_OUTCOME_RESERVED", "match:EXEC_OUTCOME_PATTERN"]));
    expect(outcomeIssues(issues, 3).map((issue) => issue.code)).toContain("EXEC_OUTCOME_WHEN");
    expect(outcomeIssues(issues, 4).map((issue) => issue.code)).toContain("EXEC_OUTCOME_NAME");
    expect(outcomeIssues(issues, 0)).toEqual([]);
    // Under the list itself, only what is about the list: a row's problem is not told twice.
    const node = { type: "host.exec", config: { outcomes: bad } };
    for (const [catalogue, copy] of [[english, english.workflows], [korean, korean.workflows]] as const) {
      expect(fieldMessages(issues, node, "outcomes", copy as never), "list").toEqual([]);
    }
  });

  it("says the refusal of a pattern with what to do instead, and says too many outcomes", () => {
    for (const catalogue of [english, korean]) {
      for (const code of ["EXEC_OUTCOMES_TOO_MANY", "EXEC_OUTCOME_NAME", "EXEC_OUTCOME_RESERVED", "EXEC_OUTCOME_DUPLICATE", "EXEC_OUTCOME_WHEN", "EXEC_OUTCOME_EXIT", "EXEC_OUTCOME_PATTERN", "EXEC_VALUES_TOO_MANY", "EXEC_VALUE_NAME", "EXEC_VALUE_TEMPLATE"] as const) {
        expect(catalogue.workflows.issues[code], code).toBeTruthy();
      }
    }
    expect(english.workflows.issues.EXEC_OUTCOME_PATTERN).toMatch(/Prefer exit codes, or make the command print a fixed first line/);
    const many = parseWorkflow(flow(Array.from({ length: 9 }, (_, index) => ({ name: `o${index}`, when: { exit: index } }))));
    expect(many.ok).toBe(false);
    if (!many.ok) {
      const listLevel = many.issues.filter((issue) => issue.code === "EXEC_OUTCOMES_TOO_MANY");
      expect(listLevel.length).toBe(1);
      expect(fieldMessages(many.issues, { type: "host.exec", config: { outcomes: [] } }, "outcomes", english.workflows as never).length).toBeGreaterThan(0);
    }
  });

  it("has every word the panel, the card and the run page use, in both languages", () => {
    for (const catalogue of [english, korean]) {
      const words = catalogue.workflows.execOutcome;
      for (const key of Object.keys(english.workflows.execOutcome) as Array<keyof typeof words>) expect(words[key], key).toBeTruthy();
      expect(catalogue.workflows.editor.outcomesMark).toContain("{count}");
      expect(catalogue.workflows.typeFields["host.exec"].outcomes).toBeTruthy();
      expect(catalogue.workflows.runView.execOutcome.taken && catalogue.workflows.runView.execOutcome.unconnected).toBeTruthy();
    }
    expect(Object.keys(korean.workflows.execOutcome)).toEqual(Object.keys(english.workflows.execOutcome));
  });
});

describe("[TC-PDWEB-275] the form, the edge labels and the card know the outcomes", () => {
  it("lists the outcomes as a field of the command and reads an outcome's name on its line", () => {
    const definition = flow([{ name: "stale", when: { exit: 2 } }]);
    expect(nodeFields("host.exec", definition.nodes[1]?.config).some((field) => field.name === "outcomes" && field.widget === "execOutcomes")).toBe(true);
    expect(edgeConditionLabel(definition.nodes[1], "stale", english.workflows as never)).toBe("stale");
    expect(edgeConditionLabel(definition.nodes[1], "stale", korean.workflows as never)).toBe("stale");
  });

  it("marks the card with how many outcomes it has and how many go nowhere", () => {
    const definition = flow([{ name: "stale", when: { exit: 2 } }, { name: "empty-line", when: { match: "^$" } }]);
    const cards = toFlowNodes(definition, indexIssues([]), english.workflows as never);
    expect(cards.find((card) => card.id === "probe")?.data.outcomes).toEqual({ count: 2, unconnected: 1 });
    expect(cards.find((card) => card.id === "a")?.data.outcomes).toBeUndefined();
    expect(toFlowNodes(flow(undefined), indexIssues([]), english.workflows as never).find((card) => card.id === "probe")?.data.outcomes).toBeUndefined();
    expect(execOutcomeWarnings(definition).map((warning) => warning.outcome)).toEqual(["empty-line"]);
  });
});

describe("[TC-PDWEB-276] the run page says which outcome a command gave", () => {
  const copy = english.workflows;
  const korea = korean.workflows;
  it("says the outcome, and says when no line left it", () => {
    expect(taskOutcomeText("host.exec", "stale", { outcome: "stale", values: {} }, copy as never)).toBe("Outcome: stale.");
    expect(taskOutcomeText("host.exec", "success", { outcome: "fresh", values: {}, unconnected: true }, copy as never)).toMatch(/outcome fresh, but no line leaves it, so the step took the branch “On success”/);
    expect(taskOutcomeText("host.exec", null, { outcome: "fresh", values: {}, unconnected: true }, copy as never)).toMatch(/took the branch “On failure”/);
    expect(taskOutcomeText("host.exec", "success", { outcome: "fresh", values: {}, unconnected: true }, korea as never)).toMatch(/fresh/);
  });

  it("says nothing for a command with no outcomes", () => {
    expect(taskOutcomeText("host.exec", "success", { result: { exitCode: 0 } }, copy as never)).toBeNull();
  });
});
