import { ISSUE_SAVE_SKIP_REASONS, parseWorkflow, WORKFLOW_SCHEMA } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import { configWith, nodeFields, saveOf, withSave } from "../src/lib/workflows/node-form";
import { savedOf, savedSentence, skippedOf } from "../src/lib/workflows/queue-text";
import { OUTPUT_TEXT_LIMIT, outputRows } from "../src/lib/workflows/step-output";

const enCopy = en.workflows as never;
const koCopy = ko.workflows as never;

describe("[TC-PDWEB-215] the editor draws save with its own widget, and the session only while the node saves", () => {
  it("shows the switch and its settings, and hides session until save is on", () => {
    expect(nodeFields("issue.get", {}).map((spec) => spec.name)).not.toContain("session");
    const on = nodeFields("issue.get", { save: {} });
    expect(on.find((spec) => spec.name === "save")?.widget).toBe("save");
    expect(on.find((spec) => spec.name === "session")?.widget).toBe("session");
  });

  it("turning save off takes the session away with it, so no hidden field is left for the parser to refuse", () => {
    const config = { connection: "tracker", issue: "acme/app#1", session: "pick", save: { attachments: true } };
    expect(configWith("issue.get", config, "save", undefined)).toEqual({ connection: "tracker", issue: "acme/app#1" });
    const base = { schema: WORKFLOW_SCHEMA, name: "S", inputs: [], nodes: [
      { id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } },
      { id: "pick", type: "session.pick", config: { want: "shell" }, position: { x: 0, y: 0 } },
      { id: "get", type: "issue.get", config: configWith("issue.get", config, "save", undefined), position: { x: 0, y: 0 } },
    ], edges: [{ id: "a", from: "start", to: "pick", when: "success" }, { id: "b", from: "pick", to: "get", when: "success" }] };
    expect(parseWorkflow(base).ok).toBe(true);
  });
});

describe("[TC-PDWEB-216] the save block as the form edits it: an empty box and a switch that is off mean the default", () => {
  it("reads the block, and writes each setting or takes it out", () => {
    expect(saveOf(undefined)).toBeNull();
    expect(saveOf([])).toBeNull();
    expect(saveOf({})).toEqual({ attachments: false });
    const block = saveOf({ folder: "notes/a", attachments: true, maxFileMiB: 5, maxFiles: 3 })!;
    expect(block).toEqual({ folder: "notes/a", attachments: true, maxFileMiB: 5, maxFiles: 3 });
    expect(withSave(block, "folder", "")).toEqual({ attachments: true, maxFileMiB: 5, maxFiles: 3 });
    expect(withSave(block, "attachments", false)).toEqual({ folder: "notes/a", maxFileMiB: 5, maxFiles: 3 });
    expect(withSave(block, "maxFiles", undefined)).toEqual({ folder: "notes/a", attachments: true, maxFileMiB: 5 });
    expect(withSave(block, "maxFileMiB", 25)).toMatchObject({ maxFileMiB: 25 });
  });
});

describe("[TC-PDWEB-217] what a step saved and left out is said in a sentence, in both languages", () => {
  const output = { saved: { folder: "notes/run-1", issuePath: "notes/run-1/issue.md", issueCut: false, files: [{}, {}], bytes: 10 }, skipped: [{ name: "3-a", reason: "too-large" }, { name: "4-b", reason: "too-large" }, { name: "5-c", reason: "over-count" }] };

  it("says where, how many, and the left-out files by reason with their count", () => {
    const saved = savedOf(output)!;
    expect(saved).toEqual({ folder: "notes/run-1", files: 2, cut: false, left: [{ reason: "too-large", count: 2 }, { reason: "over-count", count: 1 }] });
    const english = savedSentence(saved, enCopy);
    expect(english).toContain("notes/run-1");
    expect(english).toContain("2 attached files");
    expect(english).toContain("Left out 3: 2 too large, 1 over the file limit.");
    const korean = savedSentence(saved, koCopy);
    expect(korean).toContain("notes/run-1");
    expect(korean).not.toMatch(/\{|\}/);
    expect(korean).not.toBe(english);
  });

  it("says when issue.md was cut, says nothing about left-out files when none were, and reads nothing from a step that did not save", () => {
    expect(savedSentence(savedOf({ saved: { ...output.saved, issueCut: true }, skipped: [] })!, enCopy)).toContain("cut at its size limit");
    // The count reads right at none, one and many, in both languages (it said "0 attached files" and "1 attached files").
    const sentenceFor = (files: unknown[], copy: never, issueCut = false) => savedSentence(savedOf({ saved: { ...output.saved, files, issueCut }, skipped: [] })!, copy);
    const file = { name: "1-a", path: "x/attachments/1-a", size: 1, mediaType: null };
    expect(sentenceFor([], enCopy)).toBe("Saved to notes/run-1: issue.md.");
    expect(sentenceFor([file], enCopy)).toBe("Saved to notes/run-1: issue.md and 1 attached file.");
    expect(sentenceFor([file, file], enCopy)).toBe("Saved to notes/run-1: issue.md and 2 attached files.");
    expect(sentenceFor([], enCopy, true)).toBe("Saved to notes/run-1: issue.md, cut at its size limit.");
    expect(sentenceFor([], koCopy)).not.toContain("0");
    expect(sentenceFor([file], koCopy)).toBe(ko.workflows.saved.doneOne.replace("{folder}", "notes/run-1"));
    expect(savedSentence(savedOf({ saved: output.saved, skipped: [] })!, enCopy)).not.toContain("Left out");
    expect(savedOf(null)).toBeNull();
    expect(savedOf({ key: "a/b#1" })).toBeNull();
    expect(savedOf({ saved: "no" })).toBeNull();
    // `issue.get` keeps a list under `skipped`; `issue.find`'s reader does not mistake it for its own counts.
    expect(skippedOf(output)).toBeNull();
  });
});

describe("[TC-PDWEB-218] every reason and every new code has words in both languages", () => {
  it("the catalogues name each skip reason, the save codes, the form's sentences and the gate", () => {
    for (const catalogue of [en.workflows, ko.workflows]) {
      expect(Object.keys(catalogue.saved.reason).sort()).toEqual([...ISSUE_SAVE_SKIP_REASONS].sort());
      for (const code of ["SAVE_CONFLICT", "SAVE_FOLDER_INVALID", "SAVE_FAILED", "SAVE_UNAVAILABLE", "SAVE_TIMEOUT", "SAVE_LINK"]) expect((catalogue.runView.codes as Record<string, string>)[code], code).toBeTruthy();
      for (const key of ["saveOn", "saveOff", "saveGate", "saveFolder", "saveFolderHint", "saveAttachments", "saveMaxFile", "saveMaxFiles", "saveFilesHint"]) expect((catalogue.sheet as Record<string, string>)[key], key).toBeTruthy();
      expect((catalogue.fields as Record<string, string>).save).toBeTruthy();
    }
    expect(en.workflows.sheet.saveGate).toContain("same authority");
  });
});

describe("[TC-PDWEB-217] a step's output rows", () => {
  it("leaves out a key with nothing to show, and cuts long text between characters, not inside one", () => {
    const rows = outputRows({ key: "a/b#1", skipped: [], labels: ["x"], note: "", gone: null, comments: [{ id: "1" }] });
    expect(rows.map((row) => row.key)).toEqual(["key", "labels", "comments"]);
    const emoji = "\u{1F600}".repeat(OUTPUT_TEXT_LIMIT + 1);
    const [row] = outputRows({ text: emoji });
    expect(row?.text).toBe(`${"\u{1F600}".repeat(OUTPUT_TEXT_LIMIT)}…`);
    expect(row?.text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
  });
});
