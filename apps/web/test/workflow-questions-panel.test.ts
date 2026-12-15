import { WORKFLOW_SCHEMA, type WorkflowDefinition } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { addNode } from "../src/lib/workflows/graph";
import { fieldLabel, nodeFields, questionsFor, questionsOf, withQuestionsMax, withQuestionsRules } from "../src/lib/workflows/node-form";

const at = { x: 0, y: 0 };
const base: WorkflowDefinition = { schema: WORKFLOW_SCHEMA, name: "Q", inputs: [], nodes: [{ id: "start", type: "trigger.manual", config: {}, position: at }], edges: [] };

describe("[TC-PDWEB-367] a task's panel says who answers what the CLI asks", () => {
  it("starts a new task and a new wait with the AI answering, and no other node", () => {
    for (const type of ["agent.task", "agent.wait"]) {
      const placed = addNode(base, type, { position: at, after: "start" });
      expect(placed.definition.nodes.find((node) => node.id === placed.id)!.config.questions, type).toEqual({ by: "ai" });
    }
    const prompt = addNode(base, "agent.prompt", { position: at, after: "start" });
    expect(prompt.definition.nodes.find((node) => node.id === prompt.id)!.config.questions).toBeUndefined();
  });

  it("offers the field on both nodes as its own widget, labelled in both languages", () => {
    for (const type of ["agent.task", "agent.wait"]) {
      expect(nodeFields(type).find((spec) => spec.name === "questions")?.widget, type).toBe("questions");
    }
    expect(fieldLabel("agent.task", "questions", english.workflows)).toBe("When the CLI asks");
    // Translated, not the English label: the Korean words are the catalogue's (the public repository quotes no Korean).
    expect(fieldLabel("agent.wait", "questions", korean.workflows)).toMatch(/\S/);
    expect(fieldLabel("agent.wait", "questions", korean.workflows)).not.toBe(fieldLabel("agent.wait", "questions", english.workflows));
  });

  it("maps the select both ways: a person is no block, the AI keeps what was written", () => {
    expect(questionsFor("person", { by: "ai", rules: "Be careful" })).toBeUndefined();
    expect(questionsFor("ai", undefined)).toEqual({ by: "ai" });
    expect(questionsFor("ai", { by: "ai", rules: "Be careful", max: 5 })).toEqual({ by: "ai", rules: "Be careful", max: 5 });
    expect(questionsOf(undefined)).toBeNull();
    expect(questionsOf({ by: "ai", rules: "x", max: 3 })).toEqual({ rules: "x", max: 3 });
  });

  it("takes an empty rules box and an empty number box out of the block, and holds the number to 1..200", () => {
    expect(withQuestionsRules({ by: "ai", rules: "x" }, "  ")).toEqual({ by: "ai" });
    expect(withQuestionsRules({ by: "ai" }, "Never delete")).toEqual({ by: "ai", rules: "Never delete" });
    expect(withQuestionsMax({ by: "ai", max: 4 }, undefined)).toEqual({ by: "ai" });
    expect(withQuestionsMax({ by: "ai" }, 0)).toEqual({ by: "ai", max: 1 });
    expect(withQuestionsMax({ by: "ai" }, 201)).toEqual({ by: "ai", max: 200 });
    expect(withQuestionsMax({ by: "ai" }, 7)).toEqual({ by: "ai", max: 7 });
  });
});
