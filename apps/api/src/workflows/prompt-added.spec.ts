import { describe, expect, it } from "bun:test";
import type { WorkflowNode } from "@pdmux/core";
import { PARTIAL_WORDS } from "./ask-decide";
import { COMMAND_FITS, PROMPT_ADDED, promptAdded, withAdded } from "./prompt-added";

const at = { x: 0, y: 0 };
const ai = { questions: { by: "ai" } };

describe("[TC-PDFLOW-697] pdmux adds its lines only to a prompt whose questions an AI answers", () => {
  it("a task answered by an AI gets them; one a person answers does not", () => {
    const task: WorkflowNode = { id: "work", type: "agent.task", config: { text: "Fix it", ...ai }, position: at };
    expect(promptAdded({ nodes: [task], edges: [] }, task)).toBe(PROMPT_ADDED);
    const person: WorkflowNode = { ...task, config: { text: "Fix it" } };
    expect(promptAdded({ nodes: [person], edges: [] }, person)).toBeNull();
    expect(promptAdded({ nodes: [], edges: [] }, { ...task, config: { text: "Fix it", questions: { by: "person" } } })).toBeNull();
  });

  it("a prompt gets them when a wait answered by an AI follows it on success, and only then", () => {
    const prompt: WorkflowNode = { id: "ask", type: "agent.prompt", config: { text: "Fix it" }, position: at };
    const wait: WorkflowNode = { id: "wait", type: "agent.wait", config: { ...ai }, position: at };
    const edges = [{ id: "e1", from: "ask", to: "wait", when: "success" }];
    expect(promptAdded({ nodes: [prompt, wait], edges }, prompt)).toBe(PROMPT_ADDED);
    expect(promptAdded({ nodes: [prompt, { ...wait, config: {} }], edges }, prompt)).toBeNull();
    expect(promptAdded({ nodes: [prompt, wait], edges: [{ ...edges[0]!, when: "failure" }] }, prompt)).toBeNull();
    expect(promptAdded({ nodes: [prompt, { ...wait, type: "agent.task" }], edges }, prompt)).toBeNull();
  });

  it("the person's text is sent as written, and the lines after a blank line", () => {
    expect(withAdded("Fix it", PROMPT_ADDED)).toBe(`Fix it\n\n${PROMPT_ADDED}`);
    expect(withAdded("Fix it", null)).toBe("Fix it");
  });

  it("says the numbers of the refusal, from one constant", () => {
    const said = `within ${COMMAND_FITS.lines} lines of at most ${COMMAND_FITS.characters} characters`;
    expect(PROMPT_ADDED).toContain(said);
    expect(PARTIAL_WORDS).toContain(said);
    expect(PROMPT_ADDED).toContain("into a file inside the working folder first");
    expect(PROMPT_ADDED).toContain("one command at a time");
  });
});
