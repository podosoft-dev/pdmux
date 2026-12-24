/** The editor's fields for an AI named by an earlier step's answer, by the issue's label, or to differ from another pick. */
import { WORKFLOW_SCHEMA, type ProgramCaps, type WorkflowDefinition } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import type { AiRow } from "../src/lib/ais/ais";
import { aiPairsOf, aiProblem, answeredAis, mayLeaveClaude, stepsBefore } from "../src/lib/workflows/ai-fields";
import { configUntaken, configWith, nodeFields } from "../src/lib/workflows/node-form";

const position = { x: 0, y: 0 };
const names = (type: string, config: Record<string, unknown>) => nodeFields(type, config).map(({ name }) => name).filter((name) => /^(ai|labelsOf|model|effort|command|program)/u.test(name));
const row = (key: string, program: string) => ({ id: key, key, kind: "ai", label: key, enabled: true, spec: { program }, programMissing: false }) as unknown as AiRow;
const programs = [{ id: "claude" }, { id: "codex" }] as unknown as ProgramCaps[];

describe("[TC-PDAUTO-816] an AI by an answer, a label or another pick", () => {
  it("[TC-PDAUTO-816] asks for each only where it says something", () => {
    expect(names("session.pick", { want: "shell" })).toEqual(["ai", "program"]);
    expect(names("session.pick", { want: "shell", ai: "hard" })).toEqual(["ai", "aiByLabel", "aiOtherThan"]);
    expect(names("session.pick", { want: "shell", ai: "{{ nodes.sort.output.choice }}", aiByLabel: [], aiOtherThan: "first" })).toEqual(["ai", "aiFrom", "aiByLabel", "labelsOf", "aiOtherThan", "aiSameIfAlone"]);
    expect(names("agent.judge", {}).sort()).toEqual(["ai", "command", "model"]);
    expect(names("agent.judge", { ai: "codex-high" })).toEqual(["ai"]);
  });

  it("[TC-PDAUTO-816] nothing of them is left behind when the AI goes, and the judge's own model is back", () => {
    const full = { want: "shell", ai: "hard", aiByLabel: [{ label: "easy", ai: "low" }], labelsOf: "find", aiOtherThan: "first", aiSameIfAlone: true };
    expect(configUntaken("session.pick", full, "ai", { want: "shell", program: "claude" })).toEqual({ want: "shell", program: "claude" });
    const judge = { prompt: "Ready?", model: "opus" };
    const chosen = configWith("agent.judge", judge, "ai", "codex-high");
    expect(chosen).toEqual({ prompt: "Ready?", ai: "codex-high" });
    expect(configUntaken("agent.judge", chosen, "ai", judge)).toEqual(judge);
    expect(configWith("session.pick", full, "aiByLabel", undefined)).not.toHaveProperty("labelsOf");
  });

  it("[TC-PDAUTO-816] offers the answers of a judge that runs before, with the names they can be", () => {
    const definition: WorkflowDefinition = {
      schema: WORKFLOW_SCHEMA, name: "Sort", inputs: [],
      nodes: [
        { id: "go", type: "trigger.manual", config: {}, position },
        { id: "sort", type: "agent.judge", config: { prompt: "How hard?", choices: [{ id: "easy" }, { id: "hard" }, { id: "Not_A_Name" }] }, position },
        { id: "pick", type: "session.pick", config: { want: "shell" }, position },
        { id: "later", type: "agent.judge", config: { prompt: "Good?", choices: [{ id: "yes" }, { id: "no" }] }, position },
      ],
      edges: [{ id: "a", from: "go", to: "sort", when: "success" }, { id: "b", from: "sort", to: "pick", when: "easy" }, { id: "c", from: "pick", to: "later", when: "success" }],
    };
    expect(answeredAis(definition, definition.nodes[2]!)).toEqual([{ step: "sort", value: "{{ nodes.sort.output.choice }}", names: ["easy", "hard"] }]);
    expect(stepsBefore(definition, definition.nodes[3]!, ["session.pick"])).toEqual(["pick"]);
    expect(aiProblem("{{ nodes.sort.output.choice }}", [])).toBeNull();
  });

  it("[TC-PDAUTO-816] reads rows of any shape without losing one", () => {
    expect(aiPairsOf([{ label: "easy", ai: "low" }, { label: 3 }, null])).toEqual([{ label: "easy", ai: "low" }, { label: "", ai: "" }, { label: "", ai: "" }]);
    expect(aiPairsOf(["low", "hard"])).toEqual([{ label: "", ai: "low" }, { label: "", ai: "hard" }]);
    expect(aiPairsOf("low")).toEqual([]);
  });

  it("[TC-PDAUTO-816] warns of another company for any AI that is not known to stay with Claude Code", () => {
    const rows = [row("top", "claude"), row("other", "codex")];
    expect(mayLeaveClaude(["top"], rows, programs)).toBe(false);
    expect(mayLeaveClaude(["top", "other"], rows, programs)).toBe(true);
    expect(mayLeaveClaude(["gone"], rows, programs)).toBe(true);
    expect(mayLeaveClaude(["top"], null, programs)).toBe(true);
  });
});
