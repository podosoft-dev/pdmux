import { ApiError } from "@podosoft/podokit-api-client";
import { parseWorkflow, WORKFLOW_SCHEMA } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import { continueFailureWords } from "../src/lib/workflows/continue-failure";
import { wouldSendOf, wouldSendRows } from "../src/lib/workflows/dry-run-view";
import { configWith, nodeFields, saveOf, withSave } from "../src/lib/workflows/node-form";
import { savedOf, savedSentence } from "../src/lib/workflows/queue-text";

const HOST = "11111111-1111-4111-8111-111111111111";
const at = { x: 0, y: 0 };
/** What the server would take and give back: the definition through the parser and through JSON. */
function reopened(config: Record<string, unknown>): Record<string, unknown> {
  const parsed = parseWorkflow({
    schema: WORKFLOW_SCHEMA, name: "S", inputs: [],
    nodes: [{ id: "start", type: "trigger.manual", config: {}, position: at }, { id: "get", type: "issue.get", config, position: at }],
    edges: [{ id: "a", from: "start", to: "get", when: "success" }],
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  const stored = JSON.parse(JSON.stringify(parsed.definition)) as { nodes: Array<{ id: string; config: Record<string, unknown> }> };
  return stored.nodes.find((node) => node.id === "get")!.config;
}
const names = (config: Record<string, unknown>): string[] => nodeFields("issue.get", config).map((spec) => spec.name);

describe("[TC-PDWEB-425] the host an issue is saved to, and removing it once the run succeeds, survive a save", () => {
  it("keeps both as the form wrote them, and reads them back", () => {
    let config: Record<string, unknown> = { connection: "tracker", issue: "acme/app#1", save: {} };
    config = configWith("issue.get", config, "hostId", HOST);
    config = configWith("issue.get", config, "save", withSave(saveOf(config.save)!, "keep", "untilSucceeded"));
    const back = reopened(config);
    expect(back).toMatchObject({ hostId: HOST, save: { keep: "untilSucceeded" } });
    expect(saveOf(back.save)).toEqual({ attachments: false, keep: "untilSucceeded" });
    expect(nodeFields("issue.get", back).find((spec) => spec.name === "hostId")?.widget).toBe("host");
    // Switched off it is written as left out, which keeps the files.
    expect(withSave(saveOf(back.save)!, "keep", undefined)).toEqual({ attachments: false });
  });

  it("offers the host before the session, and one of them at a time", () => {
    const open = names({ save: {} });
    // Under the switch that asks for it.
    expect(open.indexOf("hostId")).toBeGreaterThan(open.indexOf("save"));
    expect(open.indexOf("hostId")).toBeLessThan(open.indexOf("session"));
    expect(names({ save: {}, hostId: HOST })).not.toContain("session");
    // A host that is picked takes the session the node had with it, so the two are never saved together.
    const moved = configWith("issue.get", { connection: "tracker", issue: "acme/app#1", session: "pick", save: {} }, "hostId", HOST);
    expect(moved).toEqual({ connection: "tracker", issue: "acme/app#1", hostId: HOST, save: {} });
  });
});

describe("[TC-PDWEB-426] a node that does not save names neither a session nor a host", () => {
  it("hides both, and takes both away when save is switched off", () => {
    expect(names({})).not.toContain("hostId");
    expect(names({})).not.toContain("session");
    for (const where of [{ hostId: HOST }, { session: "pick" }]) {
      expect(configWith("issue.get", { connection: "tracker", issue: "acme/app#1", ...where, save: {} }, "save", undefined)).toEqual({ connection: "tracker", issue: "acme/app#1" });
    }
  });
});

describe("[TC-PDFLOW-826] [TC-PDFLOW-829] [TC-PDFLOW-831] the run page says what became of the saved files", () => {
  const saved = { folder: "notes/a", issuePath: "notes/a/issue.md", issueCut: false, files: [], bytes: 1, keep: "untilSucceeded" };
  it("says each ending in its own words in both languages, and nothing while the run goes on", () => {
    for (const copy of [en.workflows, ko.workflows]) {
      const words = (state: Record<string, unknown>): string => savedSentence(savedOf({ saved: { ...saved, ...state } })!, copy as never);
      const going = words({});
      expect(words({ removed: true })).toBe(`${going} ${copy.saved.removed}`);
      expect(words({ removed: true, folderKept: true })).toBe(`${going} ${copy.saved.folderKept}`);
      expect(words({ left: true })).toBe(`${going} ${copy.saved.notRemoved}`);
      expect(words({ left: true, inUse: true })).toBe(`${going} ${copy.saved.inUse}`);
      expect(new Set([copy.saved.removed, copy.saved.folderKept, copy.saved.notRemoved, copy.saved.inUse]).size).toBe(4);
    }
  });
});

describe("[TC-PDFLOW-832] a continue refused because the files are gone", () => {
  it("names the step to continue from", () => {
    const refusal = new ApiError("CONTINUE_SAVED_GONE", "x", 409, { nodeId: "get" });
    expect(continueFailureWords(refusal, en.workflows, () => "Read the issue").text).toContain("“Read the issue”");
    expect(continueFailureWords(refusal, ko.workflows, () => "Read the issue").text).toContain("“Read the issue”");
    expect(continueFailureWords(new ApiError("CONTINUE_SAVED_GONE", "x", 409), en.workflows).text).toBe(en.workflows.errors.CONTINUE_SAVED_GONE);
  });
});

describe("[TC-PDFLOW-833] a dry run's save says which host", () => {
  it("has a row for it, and none for a run from before that did not keep it", () => {
    const output = (host?: string) => ({ sent: false, wouldSend: { kind: "save", ...(host ? { host } : {}), folder: "notes/a", files: [], skipped: [] } });
    const rows = (host?: string) => wouldSendRows(wouldSendOf(output(host))!, en.workflows).map((row) => [row.key, row.text]);
    expect(rows("build-2")).toEqual([["host", "build-2"], ["folder", "notes/a"]]);
    expect(rows()).toEqual([["folder", "notes/a"]]);
  });
});
