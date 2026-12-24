/** Choosing an AI by name in the editor, the start that follows its pick, and what the run's page says of the choice. */
import { agentStartIssues, parseWorkflow, WORKFLOW_SCHEMA, type ProgramCaps, type WorkflowDefinition } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import type { AiRow } from "../src/lib/ais/ais";
import type { Messages } from "../src/lib/i18n/messages";
import { aiProblem, followedModes, followedPick, followingConfig, startsWithOwnProgram } from "../src/lib/workflows/ai-fields";
import { configUntaken, configWith, nodeFields, nodeSummary } from "../src/lib/workflows/node-form";
import { aiPassed, passedAis, pickFacts, type PickStep } from "../src/lib/workflows/pick-view";

const words = english as unknown as Messages;
const position = { x: 0, y: 0 };
const flow = (pick: Record<string, unknown>, start: Record<string, unknown>): WorkflowDefinition => ({
  schema: WORKFLOW_SCHEMA, name: "Fix", inputs: [],
  nodes: [{ id: "go", type: "trigger.manual", config: {}, position }, { id: "pick", type: "session.pick", config: pick, position }, { id: "start", type: "agent.start", config: start, position }],
  edges: [{ id: "e1", from: "go", to: "pick", when: "success" }, { id: "e2", from: "pick", to: "start", when: "success" }],
});
const at = (definition: WorkflowDefinition, id: string) => definition.nodes.find((node) => node.id === id)!;
const row = (key: string, program: string, more: object = {}) => ({ id: key, key, kind: "ai", label: key, enabled: true, spec: { program }, programMissing: false, ...more }) as unknown as AiRow;
const list = (key: string, members: string[]) => ({ ...row(key, ""), kind: "list", spec: { members } }) as unknown as AiRow;
const names = (config: Record<string, unknown>) => nodeFields("session.pick", config).map(({ name }) => name);

describe("[TC-PDAUTO-816] a pick chooses an AI by name instead of a program", () => {
  it("[TC-PDAUTO-816] asks for it before the program, where an empty shell is wanted", () => {
    const shell = names({ want: "shell" });
    expect(shell.indexOf("ai")).toBe(shell.indexOf("program") - 1);
    expect(nodeFields("session.pick", { want: "shell" }).find(({ name }) => name === "ai")?.widget).toBe("ai");
    expect(names({ want: "idle" })).not.toContain("ai");
    // Written elsewhere for another kind of session: in sight, so that what the save refuses can be taken out.
    expect(names({ want: "idle", ai: "hard" })).toContain("ai");
  });

  it("[TC-PDAUTO-816] takes the program away, keeps what goes by the account, and gives the program back", () => {
    const before = { want: "shell", program: "claude", holdAccount: false };
    const chosen = configWith("session.pick", before, "ai", "hard");
    expect(chosen).toEqual({ want: "shell", holdAccount: false, ai: "hard" });
    expect(names(chosen)).not.toContain("program");
    expect(names(chosen)).toContain("holdAccount");
    expect(parseWorkflow(flow(chosen, {})).ok).toBe(true);
    expect(configUntaken("session.pick", chosen, "ai", before)).toEqual(before);
    expect(configWith("session.pick", chosen, "want", "idle")).toEqual({ want: "idle" });
  });

  it("[TC-PDAUTO-816] the card says its name", () => {
    expect(nodeSummary(at(flow({ want: "shell", ai: "hard" }, {}), "pick"), words.workflows)).toContain("hard");
  });

  it("[TC-PDAUTO-816] says what is wrong with a name, and claims nothing where the AIs could not be read", () => {
    const rows = [row("on", "claude"), row("off", "claude", { enabled: false }), list("dead", ["off"])];
    expect(["on", "off", "dead", "gone", ""].map((name) => aiProblem(name, rows))).toEqual([null, "off", "off", "unknown", null]);
    expect(aiProblem("gone", null)).toBe("unread");
  });
});

describe("[TC-PDAUTO-816] a start that names no program follows its pick", () => {
  it("[TC-PDAUTO-816] only where the pick chooses an AI", () => {
    const definition = flow({ want: "shell", ai: "hard" }, {});
    expect(followedPick(definition, at(definition, "start"))).toEqual({ step: "pick", names: ["hard"] });
    expect(followedPick(definition, at(definition, "pick"))).toBeNull();
    // One an answer or a label decides has several: the start may get any of them.
    const among = flow({ want: "shell", ai: "{{ nodes.sort.output.choice }}", aiFrom: ["easy", "hard"], aiByLabel: [{ label: "big", ai: "top" }] }, {});
    expect(followedPick(among, at(among, "start"))?.names.toSorted()).toEqual(["easy", "hard", "top"]);
    expect(nodeSummary(at(among, "pick"), words.workflows)).toContain("easy, hard");
    expect(nodeSummary(at(among, "pick"), words.workflows)).not.toContain("{{");
    const plain = flow({ want: "shell", program: "claude" }, { program: "claude" });
    expect(followedPick(plain, at(plain, "start"))).toBeNull();
  });

  it("[TC-PDAUTO-816] one with a program of its own is named, and following leaves nothing the save refuses", () => {
    const definition = flow({ want: "shell", ai: "hard" }, { program: "claude", model: "opus", effort: "high", permissionMode: "acceptEdits" });
    expect(startsWithOwnProgram(definition, "pick").map(({ id }) => id)).toEqual(["start"]);
    const next = flow({ want: "shell", ai: "hard" }, followingConfig(at(definition, "start").config));
    expect(at(next, "start").config).toEqual({ permissionMode: "acceptEdits" });
    expect(startsWithOwnProgram(next, "pick")).toEqual([]);
    const parsed = parseWorkflow(next);
    expect(parsed.ok && agentStartIssues(parsed.definition, [])).toEqual([]);
  });

  it("[TC-PDAUTO-816] offers the permission modes some AI it may get has", () => {
    const programs = [{ id: "claude", permissions: ["acceptEdits", "auto"] }, { id: "codex", permissions: ["acceptEdits", "bypass"] }, { id: "gemini", permissions: ["plan"] }] as unknown as ProgramCaps[];
    const rows = [row("a", "claude"), row("b", "codex"), row("c", "gemini", { enabled: false }), list("hard", ["a", "b", "c"])];
    expect(followedModes(["hard"], rows, programs)).toEqual(["acceptEdits", "auto", "bypass"]);
    expect(followedModes(["a", "b"], rows, programs)).toEqual(["acceptEdits", "auto", "bypass"]);
    expect(followedModes(["b"], rows, programs)).toEqual(["acceptEdits", "bypass"]);
  });
});

describe("[TC-PDAUTO-816] the run's page says which AI was chosen and why others were not", () => {
  const step = (output: Record<string, unknown>): PickStep => ({ nodeType: "session.pick", status: "succeeded", code: null, output, firstStartedAt: null, startedAt: null, createdAt: "2026-12-18T03:00:00Z", carriedFromRunId: null }) as unknown as PickStep;
  const ai = { id: "x", name: "codex-high", label: "Codex high", list: "hard", program: "codex", model: "gpt-5.3-codex", effort: "high", revision: 3, sameProgram: true, usage: "unknown" };

  it("[TC-PDAUTO-816] names it with what it stood for then, the list, and what nobody measured", () => {
    const { facts, said } = pickFacts(step({ ai, aiPassed: [] }), words, "en");
    expect(facts[0]).toEqual({ key: "ai", label: "AI", value: "Codex high (codex, gpt-5.3-codex, effort high)", note: "from the list hard, usage not measured, the same program as the earlier step" });
    expect([...said]).toEqual(["ai", "aiPassed"]);
    expect(pickFacts(step({ ai: { ...ai, list: undefined, model: null, effort: null, sameProgram: false, usage: "known" } }), words, "en").facts[0]).toEqual({ key: "ai", label: "AI", value: "Codex high (codex)" });
  });

  it("[TC-PDAUTO-816] says why each other one was passed over, also with a reason it has no words for", () => {
    expect(aiPassed({ aiPassed: [{ name: "claude-top", why: "used-up" }, { name: "local", why: "resting" }, { name: "new", why: "constructor" }, 7] }, words)).toEqual([
      { name: "claude-top", why: "Too little usage left on every host" },
      { name: "local", why: "Resting after a failure" },
      { name: "new", why: words.workflows.runView.pick.unknownReason },
    ]);
    expect(aiPassed({}, words)).toEqual([]);
  });

  it("[TC-PDAUTO-823] says the same of a judge and of a run, and nothing of a step that chooses none", () => {
    const output = { ai, aiPassed: [{ name: "claude-top", why: "busy" }] };
    for (const nodeType of ["agent.judge", "agent.run"]) {
      const one = { ...step(output), nodeType };
      expect(pickFacts(one, words, "en")).toMatchObject({ facts: [{ key: "ai" }], said: new Set(["ai", "aiPassed"]) });
      expect(passedAis(one, words)).toEqual([{ name: "claude-top", why: "No place or session free" }]);
    }
    const other = { ...step(output), nodeType: "host.exec" };
    expect([pickFacts(other, words, "en").facts, passedAis(other, words)]).toEqual([[], []]);
  });

  it("[TC-PDAUTO-816] leaves a value of another shape to the plain rows", () => {
    const { facts, said } = pickFacts(step({ ai: "codex", aiPassed: "none" }), words, "en");
    expect([facts, [...said]]).toEqual([[], []]);
  });
});
