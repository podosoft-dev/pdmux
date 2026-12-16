import { parseWorkflow, WORKFLOW_SCHEMA, type WorkflowIssue } from "@pdmux/core";
import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "@podosoft/podokit-api-client";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import ProblemList from "../src/lib/workflows/components/problem-list.svelte";
import WorkflowSettings from "../src/lib/workflows/components/workflow-settings.svelte";
import { WorkflowEditor } from "../src/lib/workflows/editor-state.svelte";
import { issueText } from "../src/lib/workflows/node-form";
import type { WorkflowDetail } from "../src/lib/workflows/types";
import { problemLines, refusedLines, workflowErrorWords } from "../src/lib/workflows/wording";

const page = vi.hoisted(() => ({ data: { locale: "en", messages: {} as unknown } }));
vi.mock("$app/state", () => ({ page }));

const at = { x: 0, y: 0 };
const bypass = {
  schema: WORKFLOW_SCHEMA, name: "Flow", inputs: [],
  nodes: [
    { id: "start", type: "trigger.manual", config: {}, position: at },
    { id: "pick", type: "session.pick", config: { want: "shell" }, position: at },
    { id: "launch", name: "Start the CLI", type: "agent.start", config: { program: "claude", permissionMode: "bypass" }, position: at },
  ],
  edges: [{ id: "e0", from: "start", to: "pick", when: "success" }, { id: "e1", from: "pick", to: "launch", when: "success" }],
};
const issuesOf = (raw: unknown): WorkflowIssue[] => {
  const parsed = parseWorkflow(raw);
  return parsed.ok ? [] : parsed.issues;
};

function settings(canManage: boolean, extra: Record<string, unknown>, locale: "en" | "ko" = "en"): string {
  page.data = { locale, messages: locale === "en" ? english : korean };
  const parsed = parseWorkflow({ schema: WORKFLOW_SCHEMA, name: "Flow", inputs: [], nodes: [{ id: "start", type: "trigger.webhook", config: {}, position: at }], edges: [], ...extra });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  const detail = { id: "w1", enabled: true, definition: parsed.definition, webhook: null } as unknown as WorkflowDetail;
  return render(WorkflowSettings, { props: { editor: new WorkflowEditor(parsed.definition), detail, hosts: [], editable: true, canManage, onEnabledChange: async () => {} } }).body;
}
const tag = (html: string, id: string): string => html.match(new RegExp(`<[^>]*id="${id}"[^>]*>`))?.[0] ?? "";
const isDisabled = (html: string, id: string): boolean => / disabled(=|\s|>)/.test(tag(html, id));

describe("[TC-PDWEB-447] the import dialog lists what is wrong with a refused document", () => {
  it("[TC-PDWEB-447] names the step and the reason, up to eight of them", () => {
    const copy = english.workflows;
    const refusal = new ApiError("WORKFLOW_INVALID", "x", 400, { issues: issuesOf(bypass) });
    expect(refusedLines(refusal, copy, bypass)).toEqual([`Start the CLI (nodes[2].config.permissionMode): ${copy.issues.BYPASS_NOT_ALLOWED}`]);
    const many = Array.from({ length: 12 }, (_, index) => ({ path: `nodes[${index}].config.x`, code: "FIELD_REQUIRED" }));
    expect(refusedLines(new ApiError("WORKFLOW_INVALID", "x", 400, { issues: many }), copy, null)).toHaveLength(8);
    // A problem outside every step is named by its place, and another refusal lists nothing.
    expect(problemLines([{ path: "inputs[0].key", code: "FIELD_REQUIRED" }], copy, bypass)).toEqual([`inputs[0].key: ${copy.issues.FIELD_REQUIRED}`]);
    expect(refusedLines(new ApiError("FLEET_ADMIN_REQUIRED", "x", 403, { setting: "allowBypass" }), copy, bypass)).toEqual([]);
    const html = render(ProblemList, { props: { problems: ["one", "two"], testid: "workflow-import-problems" } }).body;
    expect(html.match(/<li/g)).toHaveLength(2);
    expect(render(ProblemList, { props: { problems: [], testid: "workflow-import-problems" } }).body).not.toContain("<ul");
  });
});

describe("[TC-PDWEB-448] the settings only an administrator saves", () => {
  it("[TC-PDWEB-448] someone who is not one cannot turn bypass on, and reads why; an administrator can", () => {
    const html = settings(false, {});
    expect(isDisabled(html, "workflow-allow-bypass")).toBe(true);
    expect(tag(html, "workflow-allow-bypass")).toContain('aria-describedby="workflow-allow-bypass-admin"');
    expect(html).toMatch(new RegExp(`id="workflow-allow-bypass-admin"[^>]*>${english.workflows.settings.allowBypassAdmin}<`));
    const admin = settings(true, {});
    expect(isDisabled(admin, "workflow-allow-bypass")).toBe(false);
  });

  it("[TC-PDWEB-449] one that is on can be turned off by anyone who may edit", () => {
    expect(isDisabled(settings(false, { allowBypass: true }), "workflow-allow-bypass")).toBe(false);
  });

  it("[TC-PDWEB-448] a webhook's start approval is the same the other way round: off takes an administrator, on does not", () => {
    expect(isDisabled(settings(false, {}), "workflow-start-approval")).toBe(true);
    expect(isDisabled(settings(false, { requireStartApproval: false }), "workflow-start-approval")).toBe(false);
    expect(isDisabled(settings(true, {}), "workflow-start-approval")).toBe(false);
  });
});

describe("[TC-PDWEB-450] the words for a setting only an administrator saves", () => {
  it("[TC-PDWEB-450] [TC-PDWEB-451] the CLI start step's error is the same sentence, and it names the administrator in both languages", () => {
    const issue = issuesOf(bypass).find((item) => item.code === "BYPASS_NOT_ALLOWED");
    expect(issue).toMatchObject({ path: "nodes[2].config.permissionMode", nodeId: "launch" });
    for (const [copy, who] of [[english.workflows, "pdmux administrator"], [korean.workflows, "pdmux \uAD00\uB9AC\uC790"]] as const) {
      expect(issueText(issue ?? { code: "BYPASS_NOT_ALLOWED" }, copy)).toBe(copy.issues.BYPASS_NOT_ALLOWED);
      for (const text of [copy.issues.BYPASS_NOT_ALLOWED, copy.errors.FLEET_ADMIN_REQUIRED_BYPASS, copy.errors.FLEET_ADMIN_REQUIRED_START_APPROVAL, copy.settings.allowBypassAdmin, copy.settings.requireStartApprovalHelp]) expect(text).toContain(who);
    }
  });

  it("[TC-PDAUTO-132] a refusal that names no setting is worded as before; one that does says which", () => {
    const words = (details?: unknown): string => workflowErrorWords(new ApiError("FLEET_ADMIN_REQUIRED", "x", 403, details), english.workflows).text;
    expect(words()).toBe("Only a fleet administrator can save this setting.");
    expect(words({ setting: "something-new" })).toBe("Only a fleet administrator can save this setting.");
    expect(words({ setting: "allowBypass" })).toBe(english.workflows.errors.FLEET_ADMIN_REQUIRED_BYPASS);
    expect(words({ setting: "requireStartApproval" })).toBe(english.workflows.errors.FLEET_ADMIN_REQUIRED_START_APPROVAL);
  });
});
