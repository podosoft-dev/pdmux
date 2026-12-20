import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseWorkflow, resolveInputs, WORKFLOW_SCHEMA, type WorkflowDefinition, type WorkflowInput } from "@pdmux/core";
import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import WorkflowSettings from "../src/lib/workflows/components/workflow-settings.svelte";
import { WorkflowEditor } from "../src/lib/workflows/editor-state.svelte";
import { clearedDefault, givenInputs, offersEmptyDefault, SHOWN_INPUTS, shownInputs, withEmptyDefault, withRequired } from "../src/lib/workflows/empty-input";
import type { WorkflowDetail } from "../src/lib/workflows/types";

const page = vi.hoisted(() => ({ data: { locale: "en", messages: {} as unknown } }));
vi.mock("$app/state", () => ({ page }));

const input = (extra: Partial<WorkflowInput> = {}): WorkflowInput => ({ key: "key", label: "Key", type: "string", ...extra });
const saved = (inputs: WorkflowInput[]): Record<string, unknown> => ({ schema: WORKFLOW_SCHEMA, name: "Flow", inputs, nodes: [{ id: "start", type: "trigger.manual", config: {} }], edges: [] });

function settings(inputs: WorkflowInput[], locale: "en" | "ko" = "en"): string {
  page.data = { locale, messages: locale === "en" ? english : korean };
  const parsed = parseWorkflow(JSON.parse(JSON.stringify(saved(inputs))) as unknown);
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  const detail = { id: "w1", enabled: true, definition: parsed.definition, webhook: null } as unknown as WorkflowDetail;
  return render(WorkflowSettings, { props: { editor: new WorkflowEditor(parsed.definition), detail, hosts: [], editable: true, canManage: true, onEnabledChange: async () => {} } }).body;
}
const emptySwitch = (html: string): string | null => html.match(/<[^>]*data-testid="workflow-input-empty"[^>]*>/)?.[0] ?? null;

describe("[TC-PDWEB-416] an optional text input can say that blank means empty text", () => {
  it("[TC-PDWEB-416] the switch saves an empty default, and the reopened editor shows it on", () => {
    expect(emptySwitch(settings([input()]))).toContain('aria-checked="false"');
    const on = withEmptyDefault(input(), true);
    expect(on).toEqual(input({ default: "" }));
    // Saved, read back and opened again, the way a save goes through the document.
    const parsed = parseWorkflow(JSON.parse(JSON.stringify(saved([on]))) as unknown);
    expect(parsed.ok && parsed.definition.inputs).toEqual([on]);
    expect(emptySwitch(settings([on]))).toContain('aria-checked="true"');
  });

  it("[TC-PDWEB-416] typing over an empty default and clearing it gives the empty default back; clearing any other leaves none", () => {
    expect(clearedDefault(input({ default: "a" }), true)).toEqual(input({ default: "" }));
    expect(clearedDefault(input({ default: "a" }), false)).toEqual(input());
    expect(clearedDefault(input({ default: "a", required: true }), true)).toEqual(input({ required: true }));
  });
});

describe("[TC-PDWEB-417] the switch is there only where it says something", () => {
  it("[TC-PDWEB-417] not when the default has text, the input is required, or it is not text; off takes the default away", () => {
    for (const declared of [input({ default: "main" }), input({ required: true }), input({ type: "number" }), input({ type: "boolean" }), input({ type: "select", options: ["a"] })]) {
      expect(offersEmptyDefault(declared), JSON.stringify(declared)).toBe(false);
      expect(emptySwitch(settings([declared])), JSON.stringify(declared)).toBeNull();
    }
    expect(emptySwitch(settings([input({ type: "text" })]))).not.toBeNull();
    expect(withEmptyDefault(input({ default: "" }), false)).toEqual(input());
    expect(withRequired(input({ default: "" }), true)).toEqual(input({ required: true }));
    expect(withRequired(input({ default: "main" }), true)).toEqual(input({ default: "main", required: true }));
    expect(withRequired(input({ required: true }), false)).toEqual(input({ required: false }));
  });
});

describe("[TC-PDWEB-531] an input switched to optional says so in the file", () => {
  it("[TC-PDWEB-531] switching required off writes `required: false`, whatever the input had before", () => {
    expect(withRequired(input({ required: true, default: "main" }), false)).toStrictEqual(input({ required: false, default: "main" }));
    expect(withRequired(withRequired(input(), true), false)).toStrictEqual(input({ required: false }));
    expect(JSON.parse(JSON.stringify(withRequired(input({ required: true }), false)))).toHaveProperty("required", false);
  });

  it("[TC-PDWEB-531] a workflow opened, changed elsewhere and saved gets no key its author did not write, and keeps the one they did", () => {
    const opened = { schema: WORKFLOW_SCHEMA, name: "Flow", inputs: [input(), input({ key: "kept", required: false })], nodes: [{ id: "start", type: "trigger.manual", config: {} }], edges: [] } as unknown as WorkflowDefinition;
    const editor = new WorkflowEditor(opened);
    editor.apply({ ...editor.draft, name: "Renamed", inputs: editor.draft.inputs.map((one) => (one.key === "key" ? withEmptyDefault(one, true) : one)) });
    // What a save sends is the draft itself.
    const sent = JSON.parse(JSON.stringify(editor.draft)) as WorkflowDefinition;
    expect(sent.inputs.map((one) => [one.key, Object.hasOwn(one, "required"), one.required])).toEqual([["key", false, undefined], ["kept", true, false]]);
  });
});

describe("[TC-PDWEB-418] a cleared field in the run dialog", () => {
  it("[TC-PDWEB-418] is sent as empty text when the input has a default, and left out otherwise", () => {
    const inputs = [input({ default: "develop" }), input({ key: "none" }), input({ key: "must", required: true, default: "a" }), input({ key: "n", type: "number", default: 3 }), input({ key: "pick", type: "select", options: ["a", "b"] })];
    const given = givenInputs(inputs, { key: "", none: "", must: "x", n: "", pick: "" });
    expect(given).toEqual({ key: "", must: "x" });
    // What the run then holds, by the function the server starts it with.
    expect(resolveInputs(inputs, given)).toEqual({ ok: true, values: { key: "", must: "x", n: 3 } });
    expect(givenInputs([input({ key: "must", required: true, default: "a" })], { must: "" })).toEqual({});
    expect(givenInputs([input({ type: "boolean" })], { key: false })).toEqual({ key: false });
  });
});

describe("[TC-PDWEB-419] the words for empty text", () => {
  it("[TC-PDWEB-419] the switch and the run's empty input have words of their own in both languages", () => {
    for (const locale of ["en", "ko"] as const) {
      const words = (locale === "en" ? english : korean).workflows;
      expect(settings([input()], locale)).toContain(words.settings.inputEmptyDefault);
      expect(words.runView.emptyInput).not.toBe("");
    }
    expect(korean.workflows.settings.inputEmptyDefault).not.toBe(english.workflows.settings.inputEmptyDefault);
    expect(korean.workflows.runView.emptyInput).not.toBe(english.workflows.runView.emptyInput);
  });

  it("[TC-PDWEB-419] a run's inputs are cut to one line, and only empty text has no value", () => {
    expect(shownInputs({ key: "", n: 0, on: false, text: "two\nlines" })).toEqual({ shown: [{ key: "key", value: null }, { key: "n", value: "0" }, { key: "on", value: "false" }, { key: "text", value: "two lines" }], more: 0 });
    const many = shownInputs(Object.fromEntries(Array.from({ length: SHOWN_INPUTS + 3 }, (_, at) => [`k${at}`, "v"])));
    expect([many.shown.length, many.more]).toEqual([SHOWN_INPUTS, 3]);
    const cut = shownInputs({ long: "🗂".repeat(80) }).shown[0]?.value ?? "";
    expect(cut).toBe(`${"🗂".repeat(60)}…`);
  });

  it("[TC-PDWEB-472] a run's page tells an input left empty from one it has no value for, six at most", () => {
    const declared = ["title", "note", "tag", "late"].map((key) => ({ key }));
    expect(shownInputs({ note: "", title: "Fix it" }, declared)).toEqual({
      shown: [{ key: "note", value: null }, { key: "title", value: "Fix it" }, { key: "tag", value: null, missing: true }, { key: "late", value: null, missing: true }], more: 0,
    });
    // What the run was given comes first, and what it was not given is counted with the rest.
    const five = Object.fromEntries(Array.from({ length: 5 }, (_, at) => [`k${at}`, "v"]));
    const line = shownInputs(five, declared);
    expect([line.shown.map((input) => input.key), line.more]).toEqual([["k0", "k1", "k2", "k3", "k4", "title"], 3]);
    expect(Array.from(shownInputs({ long: "🗂".repeat(61) }).shown[0]?.value ?? "")).toHaveLength(61);
    expect(shownInputs({ long: "🗂".repeat(60) }).shown[0]?.value).toBe("🗂".repeat(60));
    // The page draws the three apart, in both languages.
    const page = readFileSync(join(import.meta.dirname, "../src/routes/(shell)/workflows/runs/[runId]/+page.svelte"), "utf8");
    expect(page).toContain("shownInputs(run.inputs ?? {}, definition?.inputs)");
    expect(page).toMatch(/input\.missing\}[^{]*\(\{copy\.runView\.missingInput\}\)[^{]*\{:else if input\.value === null\}/);
    for (const { runView } of [english.workflows, korean.workflows]) expect(new Set([runView.missingInput, runView.emptyInput, ""]).size).toBe(3);
  });
});
