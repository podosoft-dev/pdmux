import { parseWorkflow, sessionRun } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { nodeFields, nodeSummary, paletteGroup } from "../src/lib/workflows/node-form";
import { NODE_ICONS } from "../src/lib/workflows/node-icons";
import { workflowTemplate } from "../src/lib/workflows/templates";
import { managedSessions } from "../src/lib/dashboard/session-manager";
import type { HostView } from "../src/lib/dashboard/types";

describe("[TC-PDWEB-264] the editor knows session.tag", () => {
  const node = { id: "t", type: "session.tag", config: { tags: ["plan", "PR 12"] }, position: { x: 0, y: 0 } };

  it("[TC-PDWEB-264] gives it one tag per line, an icon, the session group and a summary of its tags", () => {
    const fields = nodeFields("session.tag", node.config);
    // A tag may hold a comma, so the list is edited one per line, not as a comma list.
    expect(fields.find((field) => field.name === "tags")?.widget).toBe("lines");
    expect(fields.find((field) => field.name === "session")?.widget).toBe("session");
    expect(NODE_ICONS["session.tag"]).toBeDefined();
    expect(paletteGroup("session.tag")).toBe("session");
    expect(nodeSummary(node, english.workflows, "en")).toContain("plan");
    expect(nodeSummary(node, english.workflows, "en")).toContain("PR 12");
  });

  it("[TC-PDWEB-264] a session-pick tag list that is not a list of text is refused where it is typed", () => {
    const issues = parseWorkflow({ schema: "pdmux.workflow/v1", name: "x", inputs: [], nodes: [{ id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } }, { id: "pick", type: "session.pick", config: { want: "shell" }, position: { x: 0, y: 0 } }, { ...node, config: { tags: "plan" } }], edges: [{ id: "e1", from: "start", to: "pick", when: "success" }, { id: "e2", from: "pick", to: "t", when: "success" }] });
    expect(issues.ok).toBe(false);
  });

  it("[TC-PDWEB-264] the words exist in both languages, with the node's name in each", () => {
    for (const catalog of [english, korean]) {
      expect(catalog.workflows.nodeTypes["session.tag"].label).toBeTruthy();
      expect(catalog.workflows.nodeTypes["session.tag"].description).toBeTruthy();
      expect(catalog.pdmux.pane.run).toContain("{label}");
      expect(catalog.pdmux.pane.runTags).toContain("{tags}");
      expect(catalog.pdmux.pane.openRun).toBeTruthy();
    }
    expect(korean.workflows.nodeTypes["session.tag"].label).not.toBe(english.workflows.nodeTypes["session.tag"].label);
  });

  it("[TC-PDWEB-264] the issue queue's template tags the session with the issue's title and still parses", () => {
    for (const id of ["githubIssues", "jiraIssues"] as const) {
      const definition = workflowTemplate(id, english.workflows.templates);
      const tag = definition.nodes.find((entry) => entry.type === "session.tag");
      expect(tag?.config.tags, id).toEqual(["{{ nodes.find.output.title }}"]);
      // ⚠ A tag that cannot be set (the hold ended, the run was cancelled) is no reason to fail an issue run.
      expect(tag?.onError, id).toBe("continue");
      const into = definition.edges.filter((edge) => edge.to === "tag").map((edge) => edge.from);
      const out = definition.edges.filter((edge) => edge.from === "tag").map((edge) => edge.to);
      expect([into, out], `${id}: pick, then tag, then launch`).toEqual([["pick"], ["launch"]]);
      expect(parseWorkflow(definition).ok, id).toBe(true);
    }
  });
});

describe("[TC-PDWEB-265] the sidebar and the phone read the run from the session's hold", () => {
  const run = { runId: "r1", label: "acme/app#7", subject: true, tags: ["plan"] };
  const runOf = (lease: unknown, online = true) => {
    const host = { id: "h1", label: "build-1", enabled: true, online, connected: online, sessions: [{ name: "w1", backend: "tmux", tmuxId: "$1", automation: lease === undefined ? undefined : { lease } }] } as unknown as HostView;
    return managedSessions([host])[0]?.run;
  };

  it("[TC-PDWEB-265] a managed session carries the run only while its host is online, typing or not", () => {
    expect(runOf({ run })).toEqual(run);
    expect(runOf({ run }, false)).toBeNull();
    expect(runOf({ run, intervenedAt: "2026-12-14T10:00:00.000Z" })).toEqual(run);
    expect(runOf(null)).toBeNull();
    expect(runOf(undefined)).toBeNull();
    expect(sessionRun({ run })).toEqual(run);
  });
});
