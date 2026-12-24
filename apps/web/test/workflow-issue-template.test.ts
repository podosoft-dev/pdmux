/**
 * The gallery's issue-to-pull-request template: what it is made of, and the copy the server's
 * dry run reads. The engine's spec runs that copy from start to end (`[TC-PDFLOW-344]` in
 * `apps/api/src/workflows/workflow-engine.spec.ts`); it cannot import this module, which reads
 * the app's runtime, so the English definition is kept as JSON beside it and held equal here.
 * After changing the template, write the copy again with `UPDATE_TEMPLATE_FIXTURE=1`.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CLEANUP_ENTRY_TYPE, REPEAT_TYPE, parseWorkflow, type WorkflowDefinition } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { GALLERY_ISSUE_SKIP, TEMPLATE_RUNS, WORKFLOW_TEMPLATE_IDS, workflowTemplate, type TemplateAnswers } from "../src/lib/workflows/templates";

const FIXTURE = fileURLToPath(new URL("../../api/src/workflows/fixtures/issue-template.json", import.meta.url));
const QUEUE_FIXTURE = fileURLToPath(new URL("../../api/src/workflows/fixtures/queue-template.json", import.meta.url));
/** What a person answers in the dialog: a saved connection and a repository, and nothing else. */
const ANSWERS = { connection: "github", project: "acme/app", label: "", progress: null };

const next = (definition: WorkflowDefinition, from: string, when: string): string | undefined =>
  definition.edges.find((edge) => edge.from === from && edge.when === when)?.to;
const config = (definition: WorkflowDefinition, id: string): Record<string, unknown> =>
  definition.nodes.find((node) => node.id === id)?.config ?? {};

describe("[TC-PDFLOW-344] the issue-to-pull-request template", () => {
  for (const [locale, catalog] of [["en", english], ["ko", korean]] as const) {
    const words = catalog.workflows.templates.issueEndToEnd;
    const definition = workflowTemplate("issueEndToEnd", catalog.workflows.templates);

    it(`${locale}: finds by the queue's own skip, not by labels, and saves the issue on the picked session's host`, () => {
      expect(config(definition, "find")).toEqual({ connection: "github", project: "owner/repo", order: "oldest", skip: GALLERY_ISSUE_SKIP });
      expect(definition.nodes.some((node) => "addLabels" in node.config || "labels" in node.config)).toBe(false);
      expect(config(definition, "read")).toMatchObject({ issue: "{{ subject.key }}", session: "pick", save: { attachments: true } });
      expect(config(definition, "claim")).toMatchObject({ issue: "{{ subject.key }}", stage: "implement" });
      // An overlap is said, never a stop: both branches go on to the start.
      expect([next(definition, "claim", "clear"), next(definition, "claim", "overlap")]).toEqual(["launch", "launch"]);
      // The prompt reads the folder the save answers with, in a dry run as in a real one.
      expect(words.task).toContain("{{ nodes.read.output.saved.folder }}");
    });

    it(`${locale}: starts the CLI with no mode flag, and says who can change that and where`, () => {
      expect(config(definition, "launch").permissionMode).toBe("default");
      expect(definition.allowBypass).toBeUndefined();
      expect(definition.description).toBe(words.about);
      expect(words.about).toContain(catalog.workflows.settings.allowBypass);
      expect(words.about).toContain(catalog.workflows.values.permissionMode.planBypass);
    });

    it(`${locale}: one task and one check in a repeat of three, counted from the task of the pass`, () => {
      const inside = definition.nodes.filter((node) => node.group === "tries").map((node) => [node.id, node.type]);
      expect(definition.nodes.find((node) => node.id === "tries")).toMatchObject({ type: REPEAT_TYPE, config: { max: 3 } });
      expect(inside).toEqual([["work", "agent.task"], ["typed", "handoff"], ["check", "session.check"]]);
      expect(config(definition, "check").since).toBe("work");
      expect(next(definition, "work", "done")).toBe("check");
      // Again: no answer from the task, or a check that found something missing.
      expect([next(definition, "work", "no-result"), next(definition, "check", "fail")]).toEqual(["tries", "tries"]);
    });

    it(`${locale}: the two ends read differently, by their branch and by what the hand-over says`, () => {
      expect(next(definition, "tries", "blocked")).toBe("stuck");
      expect(next(definition, "tries", "exhausted")).toBe("spent");
      // Blocked says what the task wrote; out of passes says how many were used.
      expect(config(definition, "stuck").message).toBe(words.stuck);
      expect(words.stuck).toContain("{{ nodes.work.output.value }}");
      expect(config(definition, "spent").message).toBe(words.spent);
      expect(words.spent).toContain("{{ repeat.tries.pass }}");
      expect(words.spent).not.toContain("{{ nodes.work.output.value }}");
      // [TC-PDFLOW-616] The reason is asked for on the first line, the only line the hand-over shows.
      expect(words.task).toContain("BLOCKED:");
      // [TC-PDFLOW-614] A person who typed in the session ends the pass in a hand-over that says so.
      expect(next(definition, "work", "intervened")).toBe("typed");
      expect(config(definition, "typed").message).toBe(words.typed);
      expect(words.typed).toContain("{{ subject.key }}");
    });

    it(`${locale}: asks before the push, grants it to the session, and runs out after an hour`, () => {
      expect(config(definition, "ask")).toMatchObject({ session: "pick", timeLimitMinutes: 60, options: [{ id: "push", grants: ["push"] }, { id: "stop" }] });
      expect(next(definition, "ask", "push")).toBe("ship");
      expect(next(definition, "ask", "timeout")).toBe("stuck");
      expect(next(definition, "ship", "pushed")).toBe("update");
      expect(config(definition, "update")).toEqual({ connection: "github", issue: "{{ subject.key }}", comment: words.doneComment });
    });

    it(`${locale}: the clean-up only comments, since what the run holds ends with the run`, () => {
      const cleanup = definition.nodes.find((node) => node.type === CLEANUP_ENTRY_TYPE);
      expect(cleanup?.config).toEqual({ when: "both" });
      const after = definition.edges.filter((edge) => edge.from === cleanup?.id).map((edge) => definition.nodes.find((node) => node.id === edge.to));
      expect(after.map((node) => [node?.type, node?.config])).toEqual([["issue.update", { connection: "github", issue: "{{ subject.key }}", comment: words.stoppedComment }]]);
    });
  }

  for (const [id, file] of [["issueEndToEnd", FIXTURE], ["githubIssues", QUEUE_FIXTURE]] as const) {
    it(`the server's copy of ${id} is the English template made from a person's answers`, () => {
      const definition = workflowTemplate(id, english.workflows.templates, "en", ANSWERS, undefined, { program: "claude" });
      if (process.env.UPDATE_TEMPLATE_FIXTURE === "1") writeFileSync(file, `${JSON.stringify(definition, null, 2)}\n`);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(JSON.parse(JSON.stringify(definition)));
    });
  }
});

describe("[TC-PDWEB-413] the pull request address and the claim follow the chosen GitHub connection", () => {
  const words = english.workflows.templates;
  const made = (connectionOrigin?: string, runs: TemplateAnswers["runs"] = "asks") =>
    workflowTemplate("issueEndToEnd", words, "en", { ...ANSWERS, runs, ...(connectionOrigin === undefined ? {} : { connectionOrigin }) });
  const pattern = (definition: WorkflowDefinition): RegExp => {
    const outcomes = config(definition, "ship").outcomes as Array<{ name: string; pattern: string }>;
    expect(outcomes.map((outcome) => outcome.name)).toEqual(["pushed"]);
    return new RegExp(outcomes[0]!.pattern, "u");
  };
  const other = ["https://github.com/acme/other/pull/7", "https://github.com/acme/app/pull/7 closes #1", "https://evil.example/acme/app/pull/7", "https://github.com.evil.example/acme/app/pull/7"];

  for (const runs of TEMPLATE_RUNS) {
    it(`${runs}: github.com (https://api.github.com) takes github.com's addresses of the repository only`, () => {
      const definition = made("https://api.github.com", runs);
      expect(pattern(definition).test("https://github.com/acme/app/pull/7")).toBe(true);
      for (const line of [...other, "https://ghe.example.com/acme/app/pull/7"]) expect(pattern(definition).test(line), line).toBe(false);
      expect(config(definition, "claim").repo).toBe("github.com/acme/app");
    });

    it(`${runs}: a GitHub Enterprise server (its /api/v3) takes that server's addresses of the repository only`, () => {
      const definition = made("https://ghe.example.com:8443", runs);
      expect(parseWorkflow(definition).ok).toBe(true);
      expect(pattern(definition).test("https://ghe.example.com:8443/acme/app/pull/7")).toBe(true);
      const elsewhere = ["https://github.com/acme/app/pull/7", "https://ghe.example.com/acme/app/pull/7", "http://ghe.example.com:8443/acme/app/pull/7", "https://ghe.example.com:8443/acme/other/pull/7", "https://ghe.example.com:8443/acme/app/pull/7 closes #1", "https://ghe.example.com:8443.evil.example/acme/app/pull/7"];
      for (const line of elsewhere) expect(pattern(definition).test(line), line).toBe(false);
      expect(config(definition, "claim").repo).toBe("ghe.example.com:8443/acme/app");
    });
  }

  it("names github.com nowhere in any template made for an Enterprise server", () => {
    for (const id of WORKFLOW_TEMPLATE_IDS) {
      for (const runs of TEMPLATE_RUNS) {
        const text = JSON.stringify(workflowTemplate(id, words, "en", { ...ANSWERS, runs, connectionOrigin: "https://ghe.example.com" }));
        expect(text, `${id} ${runs}`).not.toMatch(/github\\*\.com/u);
      }
    }
  });

  it("answers made before the connection's address was passed, and no answers, keep github.com", () => {
    expect(made()).toEqual(made("https://api.github.com"));
    const example = workflowTemplate("issueEndToEnd", words);
    expect(pattern(example).test("https://github.com/owner/repo/pull/1")).toBe(true);
    expect(config(example, "claim").repo).toBe("github.com/owner/repo");
  });
});
