import { describe, expect, it } from "bun:test";
import type { WorkflowNode } from "@pdmux/core";
import type { MuxAsk } from "@pdmux/protocol";
import { askPress, PARTIAL_WORDS, partialRefusal } from "./ask-decide";
import { COMMAND_FITS, FILE_FITS, PROMPT_ADDED, promptAdded, withAdded } from "./prompt-added";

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

describe("[TC-PDAUTO-459] the script a long command is sent to write fits its own question", () => {
  const ask = (tool: string): MuxAsk => ({ kind: "permission", tool, text: "deploy.sh", questions: [], id: "q" });

  it("the refusal of a long command and the lines added to a prompt name the size of a Write and of an Edit, the sizes a refused file is told", () => {
    const script = `into a file inside the working folder first (Write at most ${FILE_FITS.lines} such lines, then Edit in at most ${FILE_FITS.changed} at a time)`;
    expect(partialRefusal(ask("Bash"), null).words).toContain(script);
    expect(PROMPT_ADDED).toContain(script);
    const file = partialRefusal(ask("Write"), null).words;
    expect(file).toContain(`write at most ${FILE_FITS.lines} lines of at most ${COMMAND_FITS.characters} characters first`);
    expect(file).toContain(`at most ${FILE_FITS.changed} lines at a time`);
  });

  it("each is one line, and the refusal's record keeps all of it", () => {
    for (const words of [PARTIAL_WORDS, PROMPT_ADDED]) expect(words).not.toMatch(/[\r\n]/);
    expect(askPress({ kind: "refuse", words: PARTIAL_WORDS }, ask("Bash"), "manual").answerText).toBe(`refuse: ${PARTIAL_WORDS}`);
  });
});
