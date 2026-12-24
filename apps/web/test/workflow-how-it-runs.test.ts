/**
 * An issue template's "how it runs": without a person, the definition has no step that waits for
 * one (no approval, auto mode, an AI answers in every step that waits for a turn) and needs a label
 * or an author; asking a person makes exactly the definition the templates made before the choice.
 * The server's own check of the definitions without a person is `[TC-PDFLOW-645]` in
 * `apps/api/src/workflows/workflow-engine.spec.ts`, from the copy kept beside the other fixtures.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseWorkflow, TASK_TYPE, type WorkflowDefinition } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { templateAnswerProblems, templateNeedsFilter, TEMPLATE_QUESTIONS, workflowTemplate, type TemplateAnswers } from "../src/lib/workflows/templates";

const ALONE_FIXTURE = fileURLToPath(new URL("../../api/src/workflows/fixtures/alone-templates.json", import.meta.url));
const BEFORE = {
  issueEndToEnd: fileURLToPath(new URL("../../api/src/workflows/fixtures/issue-template.json", import.meta.url)),
  githubIssues: fileURLToPath(new URL("../../api/src/workflows/fixtures/queue-template.json", import.meta.url)),
};
const ISSUE_TEMPLATES = ["issueEndToEnd", "githubIssues", "jiraIssues"] as const;
type IssueTemplate = (typeof ISSUE_TEMPLATES)[number];

const alone = (id: IssueTemplate, more: Partial<TemplateAnswers> = {}): TemplateAnswers => ({
  connection: "tracker",
  project: id === "jiraIssues" ? "OPS" : "octo/app",
  label: "",
  author: "reporter",
  runs: "alone",
  progress: null,
  ...more,
});
const next = (definition: WorkflowDefinition, from: string, when: string): string | undefined =>
  definition.edges.find((edge) => edge.from === from && edge.when === when)?.to;
const byId = (definition: WorkflowDefinition, id: string) => definition.nodes.find((node) => node.id === id);
const TURN_STEPS = new Set([TASK_TYPE, "agent.wait"]);

describe("[TC-PDFLOW-644] without a person, no step waits for one; asking a person is the template of before", () => {
  for (const id of ISSUE_TEMPLATES) {
    for (const [locale, catalog] of [["en", english], ["ko", korean]] as const) {
      it(`${id} (${locale}): no approval, auto mode, an AI answers in every step that waits for a turn, and the definition saves`, () => {
        const definition = workflowTemplate(id, catalog.workflows.templates, locale, alone(id, { progress: { started: "doing", done: "", blocked: "stuck" } }));
        expect(parseWorkflow(definition).ok).toBe(true);
        expect(definition.allowBypass).toBeUndefined();
        expect(definition.nodes.filter((node) => node.type === "approval")).toEqual([]);
        const starts = definition.nodes.filter((node) => node.type === "agent.start");
        expect(starts.map((node) => node.config.permissionMode)).toEqual(["auto"]);
        const turns = definition.nodes.filter((node) => TURN_STEPS.has(node.type));
        expect(turns.length).toBeGreaterThan(0);
        for (const turn of turns) expect([turn.id, turn.config.questions]).toEqual([turn.id, { by: "ai", personMinutes: 30 }]);
        const ids = new Set(definition.nodes.map((node) => node.id));
        expect(definition.edges.filter((edge) => !ids.has(edge.from) || !ids.has(edge.to))).toEqual([]);
        expect(byId(definition, "find")?.config.author).toBe("reporter");
      });
    }
  }

  it("issue to pull request: the checked work goes straight to the push, and a refused push says why to the person", () => {
    const words = english.workflows.templates.issueEndToEnd;
    const definition = workflowTemplate("issueEndToEnd", english.workflows.templates, "en", alone("issueEndToEnd"));
    expect(next(definition, "tries", "done")).toBe("ship");
    expect([byId(definition, "ship")?.onError, next(definition, "ship", "success")]).toEqual(["continue", "unshippedNote"]);
    expect(next(definition, "unshippedNote", "success")).toBe("unshipped");
    expect(byId(definition, "unshipped")?.config.message).toBe(words.unshippedAlone);
    expect(definition.description).toBe(words.aboutAlone);
    expect(byId(definition, "ship")?.config.questions).toEqual({ by: "ai", personMinutes: 30 });
  });


  it("needs a label or an author without a person, and neither when a person is asked", () => {
    expect(templateNeedsFilter(alone("githubIssues", { author: "" }))).toBe(true);
    expect(templateNeedsFilter(alone("githubIssues", { author: "  ", label: " " }))).toBe(true);
    expect(templateNeedsFilter(alone("githubIssues", { author: "", label: "queue" }))).toBe(false);
    expect(templateNeedsFilter(alone("githubIssues"))).toBe(false);
    expect(templateNeedsFilter(alone("githubIssues", { author: "", runs: "asks" }))).toBe(false);
  });

  it("an author in another shape than the definition's is refused at its field", () => {
    const questions = TEMPLATE_QUESTIONS.githubIssues;
    if (!questions) throw new Error("githubIssues asks");
    expect(templateAnswerProblems(questions, alone("githubIssues", { author: "two words" }))).toEqual({ author: "author" });
    expect(templateAnswerProblems(questions, alone("githubIssues", { author: "a".repeat(129) }))).toEqual({ author: "author" });
    expect(templateAnswerProblems(questions, alone("githubIssues", { author: "557058:f1-a" }))).toEqual({});
  });

  it("both descriptions say an answer in the pdmux terminal keeps the run going, not that it hands the run over", () => {
    const words = english.workflows.templates.issueEndToEnd;
    for (const text of [words.about, words.aboutAlone]) {
      expect(text).not.toMatch(/hands the run over/);
      expect(text).toContain("keeps the run going; anything else typed there stops it");
    }
  });

  for (const [id, file] of Object.entries(BEFORE)) {
    it(`${id}: asking a person makes the definition kept from before the choice existed`, () => {
      const definition = workflowTemplate(id as IssueTemplate, english.workflows.templates, "en", { connection: "github", project: "acme/app", label: "", author: "", runs: "asks", progress: null }, undefined, { program: "claude" });
      expect(JSON.parse(JSON.stringify(definition))).toEqual(JSON.parse(readFileSync(file, "utf8")));
    });
  }

  it("the server's copy is the three templates without a person, in English, picked by an author", () => {
    const made = Object.fromEntries(ISSUE_TEMPLATES.map((id) => [id, workflowTemplate(id, english.workflows.templates, "en", alone(id), undefined, { program: "claude" })]));
    if (process.env.UPDATE_TEMPLATE_FIXTURE === "1") writeFileSync(ALONE_FIXTURE, `${JSON.stringify(made, null, 2)}\n`);
    expect(JSON.parse(readFileSync(ALONE_FIXTURE, "utf8"))).toEqual(JSON.parse(JSON.stringify(made)));
  });
});

describe("[TC-PDFLOW-681] the queue without a person closes only checked, committed work and leaves the rest to a person with one comment", () => {
  const HELD = ["heldBlocked", "heldQuestion", "heldStopped", "heldUnchecked"];
  for (const id of ["githubIssues", "jiraIssues"] as const) {
    for (const [locale, catalog] of [["en", english], ["ko", korean]] as const) {
      it(`${id} (${locale}): every way out of the work, the check before closing, one comment, labels as written`, () => {
        const definition = workflowTemplate(id, catalog.workflows.templates, locale, alone(id, { progress: { started: "doing", done: "", blocked: "stuck" } }));
        const ways = ["done", "blocked", "waiting", "no-result", "intervened", "interrupted", "failure"];
        expect(ways.map((when) => next(definition, "work", when))).toEqual(["check", "saidBlocked", "heldQuestion", "heldStopped", "heldStopped", "heldStopped", "heldStopped"]);
        expect(["pick", "launch"].map((from) => next(definition, from, "failure"))).toEqual(["heldStopped", "heldStopped"]);
        // DONE closes only when the session's repository says the run committed and left nothing uncommitted.
        expect(byId(definition, "check")?.config).toEqual({ since: "work", rules: [{ id: "work", kind: "git", test: "clean", scope: "run" }] });
        expect([next(definition, "check", "fail"), next(definition, "kept", "true"), next(definition, "keptOwn", "true"), next(definition, "check", "pass"), next(definition, "pushed", "true"), next(definition, "pushedOwn", "true")]).toEqual(["kept", "keptOwn", "namedDone", "pushed", "pushedOwn", "namedPushed"]);
        // The comment names the commits only where the CLI's line held some; else it says it named none.
        expect(["namedDone", "namedPushed"].map((from) => [next(definition, from, "true"), next(definition, from, "false"), next(definition, from, "failure")])).toEqual([["saidDone", "finishUnnamed", "finishUnnamed"], ["saidPushed", "finishPushedUnnamed", "finishPushedUnnamed"]]);
        const unchecked: Array<[string, string]> = [["check", "no-record"], ["check", "failure"], ["kept", "false"], ["kept", "failure"], ["pushed", "false"], ["pushed", "failure"], ["keptOwn", "false"], ["keptOwn", "failure"], ["pushedOwn", "false"], ["pushedOwn", "failure"]];
        expect(unchecked.map(([from, when]) => next(definition, from, when))).toEqual(unchecked.map(() => "saidUnchecked"));
        const closing = definition.nodes.filter((node) => node.type === "issue.update" && node.config.status !== undefined).map((node) => node.id);
        expect(closing).toEqual(["finishUnnamed", "finish", "finishSaid", "finishPushedUnnamed", "finishPushed", "finishPushedSaid"]);
        expect(byId(definition, "finish")?.config.comment).toContain("{{ nodes.work.output.detail }}");
        expect(closing.map((node) => String(byId(definition, node)?.config.comment)).some((comment) => comment.includes("output.value"))).toBe(false);
        // Each other way: one comment in words of its own, the labels moved back, then the hand-over.
        for (const held of HELD) {
          const config = byId(definition, held)?.config ?? {};
          expect([held, config.comment, config.addLabels, config.removeLabels]).toEqual([held, expect.not.stringContaining("{{"), ["stuck"], ["doing"]]);
          expect(definition.edges.filter((edge) => edge.from === held).map((edge) => [edge.to, edge.when])).toEqual([["person", "success"]]);
        }
        expect(byId(definition, "person")?.type).toBe("handoff");
        expect(next(definition, "cleanup", "success")).toBe("note");
        expect(byId(definition, "note")?.config).toMatchObject({ addLabels: ["stuck"], removeLabels: ["doing"], comment: expect.not.stringContaining("{{") });
        // Tried once: a run that ended without DONE leaves the issue to the person.
        expect((byId(definition, "find")?.config.skip as { maxAttempts?: number } | undefined)?.maxAttempts).toBe(1);
        const labels = definition.nodes.flatMap((node) => [node.config.addLabels, node.config.removeLabels, node.config.labels].flat()).filter((label) => label !== undefined);
        expect([...new Set(labels)].sort()).toEqual(["doing", "stuck"]);
      });
    }
  }

  it("no label is moved when none was written, and DONE holds only short commit hashes", () => {
    const definition = workflowTemplate("githubIssues", english.workflows.templates, "en", alone("githubIssues"));
    expect(definition.nodes.filter((node) => node.config.addLabels !== undefined || node.config.removeLabels !== undefined)).toEqual([]);
    const outcomes = byId(definition, "work")?.config.outcomes as Array<{ name: string; pattern: string }>;
    const done = new RegExp(outcomes.find((outcome) => outcome.name === "done")?.pattern ?? "");
    expect(["DONE 1a2b3c4", "DONE 1a2b3c4 5d6e7f8 ", "DONE", "DONE: fixed", "DONE 1a2b3c4 token=abc", "DONE ghp_abcdefghijklmnop"].map((line) => done.test(line))).toEqual([true, true, false, false, false, false]);
    expect(byId(definition, "work")?.config.text).toBe(english.workflows.templates.issueQueue.task);
  });
});

describe("[TC-PDFLOW-713] the queue without a person closes only on commits the run made itself", () => {
  it("routes through the run's own commits, and the comment that keeps the issue open is true of work put aside", () => {
    for (const id of ["githubIssues", "jiraIssues"] as const) {
      for (const [locale, catalog] of [["en", english], ["ko", korean]] as const) {
        const definition = workflowTemplate(id, catalog.workflows.templates, locale, alone(id));
        // Committed and not pushed, or pushed: either way the run's own commits, which an older agent does not report.
        for (const own of ["keptOwn", "pushedOwn"]) expect([own, byId(definition, own)?.config]).toEqual([own, { left: "{{ nodes.check.output.verdicts.0.own }}", op: "gt", right: "0" }]);
        expect(definition.edges.filter((edge) => edge.to === "namedDone" || edge.to === "namedPushed").map((edge) => [edge.from, edge.when])).toEqual([["keptOwn", "true"], ["pushedOwn", "true"]]);
        // The comment that keeps the issue open is the catalogue's, in each language.
        expect([byId(definition, "heldUnchecked")?.config.comment, byId(definition, "heldUncheckedSaid")?.config.comment]).toEqual([catalog.workflows.templates.issueQueue.heldUnchecked, catalog.workflows.templates.issueQueue.heldUncheckedSaid]);
      }
    }
    // It names what pdmux could not confirm, not a finding that a stash or a pull would make false.
    const words = english.workflows.templates.issueQueue;
    for (const text of [words.heldUnchecked, words.heldUncheckedSaid]) {
      expect(text).toContain("could not confirm that it committed work of its own and left nothing uncommitted or put aside");
      expect(text).not.toContain("found no new commit");
    }
  });
});
