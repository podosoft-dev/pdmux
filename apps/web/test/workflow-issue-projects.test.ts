import { parseWorkflow, WORKFLOW_SCHEMA } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import { configWith, nodeFields } from "../src/lib/workflows/node-form";

const projects = [{ project: "acme/app", base: "main", check: "make test" }, { project: "acme/site", base: "main", enabled: false }];
const listed = { connection: "tracker", projects, labels: ["ready"], skip: { held: "any", maxAttempts: 3 } };

describe("[TC-PDAUTO-780] the editor keeps a list of repositories while other settings change", () => {
  it("[TC-PDAUTO-780] every other field changes without touching it, and the result still parses", () => {
    const changes: Array<[string, unknown]> = [["labels", ["now"]], ["labels", undefined], ["order", "newest"], ["skip", undefined], ["peek", true], ["connection", "other"], ["author", "octo"]];
    for (const [name, value] of changes) {
      const next = configWith("issue.find", listed, name, value, name === "connection" ? "jira" : undefined);
      expect(next.projects, name).toEqual(projects);
      const parsed = parseWorkflow({
        schema: WORKFLOW_SCHEMA, name: "Round", inputs: [],
        nodes: [{ id: "start", type: "trigger.manual", config: {} }, { id: "find", type: "issue.find", config: next }],
        edges: [{ id: "e1", from: "start", to: "find", when: "success" }],
      });
      expect(parsed.ok, name).toBe(true);
    }
  });

  it("[TC-PDAUTO-780] draws the box of one repository only without a list, and every other field either way", () => {
    const names = (config: Record<string, unknown>) => nodeFields("issue.find", config, "github").map((field) => field.name);
    const one = names({ connection: "tracker", project: "acme/app", labels: ["ready"], skip: { held: "any", maxAttempts: 3 } });
    expect(one.slice(one.indexOf("projects"), one.indexOf("projects") + 2)).toEqual(["projects", "project"]);
    expect(names(listed)).toEqual(one.filter((name) => name !== "project"));
    // Written with both, neither is hidden: the save is refused until one goes, and it has to be there to be emptied.
    expect(names({ ...listed, project: "acme/app" })).toEqual(one);
  });

  it("[TC-PDAUTO-780] an old step gets no list by being changed", () => {
    const old = { connection: "tracker", project: "acme/app" };
    expect(configWith("issue.find", old, "order", "newest")).toEqual({ ...old, order: "newest" });
  });
});

describe("[TC-PDAUTO-746] each refusal of a list has words in both languages", () => {
  it("[TC-PDAUTO-746] says them", () => {
    for (const code of ["ISSUE_PROJECT_TWICE", "ISSUE_PROJECTS_EMPTY", "ISSUE_PROJECTS_TOO_MANY", "ISSUE_PROJECT_DUPLICATE", "ISSUE_PROJECT_CHECK_REQUIRED"] as const) {
      expect(en.workflows.issues[code].length).toBeGreaterThan(0);
      expect(ko.workflows.issues[code]).toMatch(/\p{Script=Hangul}/u);
    }
  });
});
