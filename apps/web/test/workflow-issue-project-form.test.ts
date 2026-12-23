import { parseWorkflow, WORKFLOW_SCHEMA, type HttpConnectionKind, type WorkflowIssue } from "@pdmux/core";
import { describe, expect, it, vi } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import type { Messages } from "../src/lib/i18n/messages";
import { isProjectListIssue, landWords, lookedAt, lookedAtSummary, newProjectRow, rowProblems, rowsNamed, toOne, toSeveral, withProjectRows, withRowPart, type ProjectRow } from "../src/lib/workflows/issue-project-form";
import { lastErrorText, lastProjectErrors, notLookedText, projectErrorsOf, projectErrorText, repositoryFacts } from "../src/lib/workflows/issue-project-result";
import { fieldMessages, issueText } from "../src/lib/workflows/node-form";
import { hiddenOutputKeys } from "../src/lib/workflows/run-model";
import type { WorkflowRunView, WorkflowStepView } from "../src/lib/workflows/types";

const words = { en: en.workflows, ko: ko.workflows } as unknown as Record<"en" | "ko", Messages["workflows"]>;
const one = { connection: "tracker", project: "acme/app", labels: ["ready"] };

function issuesOf(projects: unknown): WorkflowIssue[] {
  const parsed = parseWorkflow({
    schema: WORKFLOW_SCHEMA, name: "Round", inputs: [],
    nodes: [{ id: "start", type: "trigger.manual", config: {} }, { id: "find", type: "issue.find", config: { connection: "tracker", projects } }],
    edges: [{ id: "e1", from: "start", to: "find", when: "success" }],
  });
  return parsed.ok ? [] : parsed.issues;
}
const said = (rows: ProjectRow[], index: number, kind: HttpConnectionKind = "github") => rowProblems(issuesOf(rows), index, rows[index]!, kind, words.en);

describe("[TC-PDWEB-575] a list of repositories as the editor writes it", () => {
  it("[TC-PDWEB-575] one repository becomes the first row, where it stood, and back again as it was", () => {
    const list = toSeveral(one);
    expect(list).toEqual({ connection: "tracker", projects: [{ project: "acme/app", base: "main" }], labels: ["ready"] });
    expect(Object.keys(list)).toEqual(["connection", "projects", "labels"]);
    // Equal as text: the editor calls a draft changed by comparing that.
    expect(JSON.stringify(toOne(list))).toBe(JSON.stringify(one));
    expect(toSeveral({ connection: "tracker" })).toEqual({ connection: "tracker", projects: [] });
    expect(toOne({ connection: "tracker", projects: [] })).toEqual({ connection: "tracker" });
  });

  it("[TC-PDWEB-575] choosing several again gives the list back, with the name that was typed in between first", () => {
    const rows = [{ project: "acme/app", base: "dev", check: "make" }, { project: "acme/site", base: "main", enabled: false }];
    const alone = toOne(withProjectRows(one, rows));
    expect(alone).toEqual(one);
    expect(toSeveral(alone, rows).projects).toEqual(rows);
    expect(toSeveral({ ...alone, project: "acme/new" }, rows).projects).toEqual([{ ...rows[0], project: "acme/new" }, rows[1]]);
  });

  it("[TC-PDWEB-575] a row says only what is not so by itself, and keeps what the editor does not know", () => {
    const row = { ...newProjectRow("acme/app"), later: 1 };
    expect(withRowPart(row, "enabled", false)).toEqual({ ...row, enabled: false });
    expect(withRowPart({ ...row, enabled: false }, "enabled", true)).toEqual(row);
    expect(withRowPart(row, "project", " acme/site ")).toEqual({ ...row, project: "acme/site" });
    expect(withRowPart(row, "check", "a &&\n b ").check).toBe("a &&\n b ");
    expect(withRowPart(row, "check", "  ")).toEqual(row);
  });

  it("[TC-PDWEB-575] the card and the tracker's settings read the rows that are on", () => {
    const rows = [{ project: "acme/old", enabled: false }, { project: "acme/app" }, { project: "acme/site" }];
    expect(lookedAt(one)).toEqual(["acme/app"]);
    expect(lookedAt({ projects: rows })).toEqual(["acme/app", "acme/site"]);
    expect(lookedAt(undefined)).toEqual([]);
    expect(lookedAtSummary({ projects: rows }, words.en)).toBe("Repositories: 2");
    expect(lookedAtSummary({ projects: rows.slice(0, 2) }, words.en)).toBe("acme/app");
    expect(lookedAtSummary(one, words.en)).toBe("acme/app");
  });
});

describe("[TC-PDWEB-576] what is wrong with a list is said where it is", () => {
  it.each([
    ["a name without its owner", [{ project: "acme", base: "main" }], 0, "project", "wrong.project"],
    ["no name yet", [newProjectRow()], 0, "project", "wrong.project"],
    ["no branch", [{ project: "acme/app", base: "" }], 0, "base", "wrong.baseMissing"],
    ["a branch git refuses", [{ project: "acme/app", base: "a..b" }], 0, "base", "wrong.base"],
    ["a check that is too long", [{ project: "acme/app", base: "main", check: "x".repeat(1_001) }], 0, "check", "wrong.check"],
  ] as const)("[TC-PDWEB-576] %s", (_what, rows, index, part, key) => {
    const text = words.en.issueProjects.wrong[key.slice("wrong.".length) as keyof Messages["workflows"]["issueProjects"]["wrong"]];
    expect(said(rows as unknown as ProjectRow[], index)).toEqual([{ part, text }]);
  });

  it("[TC-PDWEB-576] a repository that is there twice is named on the second row, whatever its case", () => {
    const rows = [{ project: "acme/app", base: "main" }, { project: "Acme/App", base: "main" }];
    expect(said(rows, 0)).toEqual([]);
    expect(said(rows, 1)).toEqual([{ part: "project", text: words.en.issues.ISSUE_PROJECT_DUPLICATE }]);
    expect(said([{ project: "ops", base: "main" }], 0, "jira")).toEqual([{ part: "project", text: words.en.issueProjects.wrong.key }]);
  });

  it("[TC-PDWEB-576] row 1 and row 10 are two rows, and only the list's own problem stands under the list", () => {
    const rows = Array.from({ length: 11 }, (_, index) => ({ project: index === 10 ? "bad" : `acme/r${index}`, base: "main" }));
    expect(said(rows, 1)).toEqual([]);
    expect(said(rows, 10)).toHaveLength(1);
    const node = (projects: unknown) => ({ type: "issue.find", config: { projects } });
    expect(fieldMessages(issuesOf(rows), node(rows), "projects", words.en)).toEqual([]);
    expect(fieldMessages(issuesOf([]), node([]), "projects", words.en)).toEqual([words.en.issues.ISSUE_PROJECTS_EMPTY]);
    expect(issuesOf([]).filter(isProjectListIssue)).toHaveLength(1);
  });

  it("[TC-PDWEB-576] no refusal of a row is said with the parser's code", () => {
    const rows = [{ project: "x", base: "", check: 1, land: "now", enabled: 1, extra: 1 }, { project: "a/b", base: "main", land: "base" }];
    for (const lang of ["en", "ko"] as const) for (const [index, row] of rows.entries()) {
      const found = rowProblems(issuesOf(rows), index, row, "github", words[lang]);
      expect(found.length).toBeGreaterThan(0);
      for (const { text } of found) expect(text).not.toMatch(/[A-Z]+_[A-Z]+|projects\[/);
    }
    expect(issueText({ code: "ISSUE_PROJECTS_EMPTY" }, words.ko)).toMatch(/\p{Script=Hangul}/u);
  });
});

describe("[TC-PDWEB-577] how a row's changes go in", () => {
  const row = newProjectRow("acme/app");
  it("[TC-PDWEB-577] follows the check, until a person chooses a pull request", () => {
    const checked = withRowPart(row, "check", "make test");
    expect(checked).toEqual({ ...row, check: "make test" });
    expect(landWords(checked, words.en)).toBe("Applied to main automatically");
    expect(landWords(withRowPart(checked, "check", ""), words.en)).toBe(words.en.issueProjects.landPr);
    const chosen = withRowPart(checked, "land", "pr");
    expect(chosen.land).toBe("pr");
    expect(withRowPart(chosen, "check", "make all").land).toBe("pr");
    expect(withRowPart(withRowPart(chosen, "check", ""), "check", "make").land).toBe("pr");
    expect(withRowPart(chosen, "land", "base")).toEqual(checked);
  });

  it("[TC-PDWEB-577] an emptied check takes a written land base with it, so the list can still be saved", () => {
    const emptied = withRowPart({ ...row, check: "make", land: "base" }, "check", " ");
    expect(emptied).toEqual(row);
    expect(issuesOf([emptied])).toEqual([]);
    expect(withRowPart(row, "land", "base")).toEqual(row);
  });
});

const step = (over: Partial<WorkflowStepView>): WorkflowStepView => ({ nodeId: "find", nodeType: "issue.find", status: "succeeded", finishedAt: "2026-12-23T06:30:00.000Z", output: null, ...over }) as WorkflowStepView;
const denied = { project: "acme/billing", code: "ISSUE_TRACKER_DENIED", status: 403 };

describe("[TC-PDWEB-578] what the last run could not read", () => {
  const api = (runs: Record<string, WorkflowStepView[]>, over: Record<string, Partial<WorkflowRunView>> = {}) => ({
    runs: vi.fn(async () => ({ runs: Object.keys(runs).map((id) => ({ id, ...over[id] }) as WorkflowRunView) })),
    getRun: vi.fn(async (id: string) => ({ steps: runs[id]! })),
  });

  it("[TC-PDWEB-578] is read from the newest run whose find has ended, also one that only checked or failed", async () => {
    const runs = api({ waiting: [step({ status: "running", finishedAt: null })], other: [step({ nodeId: "else" })], failed: [step({ status: "failed", output: { projectErrors: [denied] } })], older: [step({ output: { projectErrors: [] } })] });
    expect(await lastProjectErrors(runs, "w1", "find")).toEqual({ at: "2026-12-23T06:30:00.000Z", errors: [denied] });
    expect(runs.runs).toHaveBeenCalledWith("w1", 5, "", true);
    expect(runs.getRun).toHaveBeenCalledTimes(3);
  });

  it("[TC-PDWEB-578] an error an older run had is not the last run's", async () => {
    expect(await lastProjectErrors(api({ newest: [step({ output: { found: true } })], older: [step({ output: { projectErrors: [denied] } })] }), "w1", "find")).toEqual({ at: "2026-12-23T06:30:00.000Z", errors: [] });
    expect(await lastProjectErrors(api({}), "w1", "find")).toBeNull();
    expect(await lastProjectErrors(api({ judge: [step({ output: { projectErrors: [denied] } })] }, { judge: { onlyNodeId: "judge" } }), "w1", "find")).toBeNull();
  });

  it("[TC-PDWEB-578] says why and when in both languages, never with the code", () => {
    expect(lastErrorText(denied, "2026-12-23T06:30:00Z", "2026-12-23T09:00:00Z", words.en, "en")).toMatch(/^Today \d\d:30: The connection may not see this repository\.$/);
    expect(lastErrorText(denied, "2026-12-20T06:30:00Z", "2026-12-23T09:00:00Z", words.en, "en")).toMatch(/20.*: The connection may not see/);
    const codes = ["ISSUE_NOT_FOUND", "ISSUE_TRACKER_DENIED", "ISSUE_TRACKER_RATE_LIMITED", "ISSUE_TRACKER_UNAVAILABLE", "ISSUE_STEP_TIME_UP", "ISSUE_PROJECT_REQUIRED", "ISSUE_TRACKER_REFUSED"];
    for (const lang of ["en", "ko"] as const) {
      const texts = codes.map((code) => projectErrorText({ code, status: null }, words[lang]));
      expect(new Set(texts).size).toBe(codes.length);
      for (const text of texts) expect(text).not.toMatch(/[A-Z]+_[A-Z]+/);
    }
    expect(projectErrorText({ code: "ISSUE_TRACKER_RATE_LIMITED", status: 403 }, words.en)).toBe(words.en.issueProjects.unreadable.limited);
    expect(projectErrorText({ code: "SOMETHING", status: 503 }, words.en)).toBe(words.en.issueProjects.unreadable.unavailable);
  });

  it("[TC-PDWEB-578] the run says what was chosen, how it goes in, and why some were not looked at", () => {
    const output = { found: true, repository: { project: "acme/app", base: "dev", check: "make", land: "base" }, projectErrors: [denied, { project: 7 }], projectsNotLooked: 3, lastProject: "acme/app" };
    expect(repositoryFacts(output, words.en).map(({ key, value }) => [key, value])).toEqual([["repository", "acme/app"], ["land", "Applied to dev automatically"], ["check", "make"]]);
    expect(projectErrorsOf(output)).toEqual([denied]);
    expect(notLookedText(output, words.en)).toBe("Not looked at because time ran out: 3");
    expect(notLookedText({ projectsNotLooked: 2, projectErrors: [{ project: "a/b", code: "ISSUE_TRACKER_RATE_LIMITED", status: 429 }] }, words.en)).toBe("Not looked at because requests were limited: 2");
    expect(hiddenOutputKeys("issue.find")).toEqual(expect.arrayContaining(["repository", "projectErrors", "projectsNotLooked", "lastProject"]));
    // A step with one repository says none of it.
    expect([repositoryFacts({ found: true }, words.en), notLookedText({ found: false }, words.en), projectErrorsOf(null)]).toEqual([[], null, []]);
  });
});

describe("[TC-PDWEB-579] a long list", () => {
  it("[TC-PDWEB-579] is narrowed by name, and the open row stays while its own name is typed", () => {
    const rows = Array.from({ length: 50 }, (_, index) => ({ project: `acme/service-${index}` }));
    expect(rowsNamed(rows, "", null)).toHaveLength(50);
    expect(rowsNamed(rows, " SERVICE-4", null)).toEqual([4, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49]);
    expect(rowsNamed(rows, "service-49", 2)).toEqual([2, 49]);
  });
});
