/** New workflows name no fixed program: what the person chose is what their coding steps run. */
import { readFileSync } from "node:fs";
import { AI_PROGRAM_IDS, parseWorkflow } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import { TEMPLATE_QUESTIONS, WORKFLOW_TEMPLATE_IDS, workflowTemplate, type TemplateCoder, type TemplateRuns } from "../src/lib/workflows/templates";

const made = (id: (typeof WORKFLOW_TEMPLATE_IDS)[number], runs: TemplateRuns, coder?: TemplateCoder) =>
  workflowTemplate(id, english.workflows.templates, "en", TEMPLATE_QUESTIONS[id] ? { connection: "tracker", project: id === "jiraIssues" ? "OPS" : "acme/app", label: "queue", author: "", runs, progress: null } : undefined, undefined, coder);

describe("[TC-PDAUTO-734] a new workflow names no program by itself", () => {
  for (const id of WORKFLOW_TEMPLATE_IDS) for (const runs of ["alone", "asks"] as const) {
    it(`[TC-PDAUTO-734] ${id}, ${runs}: the pick names the chosen AI, and the start names nothing`, () => {
      const definition = made(id, runs, { ai: "hard-work" });
      expect(parseWorkflow(definition).ok).toBe(true);
      const starts = definition.nodes.filter(({ type }) => type === "agent.start");
      for (const { config } of starts) expect([config.program, config.model, config.effort]).toEqual([undefined, undefined, undefined]);
      const picks = definition.nodes.filter(({ type }) => type === "session.pick");
      expect(picks.filter(({ config }) => config.program !== undefined)).toEqual([]);
      if (starts.length > 0) expect(picks.map(({ config }) => config.ai)).toEqual(["hard-work"]);
    });

    it(`[TC-PDAUTO-734] ${id}, ${runs}: with no AI, the pick and the start name the program the person chose`, () => {
      const definition = made(id, runs, { program: "codex" });
      expect(parseWorkflow(definition).ok).toBe(true);
      const starts = definition.nodes.filter(({ type }) => type === "agent.start");
      expect(starts.map(({ config }) => config.program)).toEqual(starts.map(() => "codex"));
      if (starts.length > 0) expect(definition.nodes.filter(({ type }) => type === "session.pick").map(({ config }) => [config.program, config.ai])).toEqual([["codex", undefined]]);
    });
  }

  it("[TC-PDAUTO-734] the AI that chooses a host is the chosen one too, and its own where a program was chosen", () => {
    const decider = (coder: TemplateCoder) => workflowTemplate("chooseHost", english.workflows.templates, "en", undefined, { decides: "ai", hostId: "11111111-1111-4111-8111-000000000001" }, coder).nodes.find(({ type }) => type === "agent.judge")?.config;
    expect(decider({ ai: "hard-work" })).toMatchObject({ ai: "hard-work" });
    expect(Object.keys(decider({ program: "codex" }) ?? {})).toEqual(["hostId", "prompt", "choicesFrom"]);
  });

  it("[TC-PDAUTO-734] no program is written in the templates", () => {
    const source = readFileSync(new URL("../src/lib/workflows/templates.ts", import.meta.url), "utf8");
    expect(AI_PROGRAM_IDS.filter((program) => source.includes(`"${program}"`))).toEqual([]);
  });
});
