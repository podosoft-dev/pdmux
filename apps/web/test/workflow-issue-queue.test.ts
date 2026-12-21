import { ISSUE_SKIP_DEFAULT, parseWorkflow, WORKFLOW_SCHEMA } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import { addNode, defaultConfig } from "../src/lib/workflows/graph";
import { nodeFields, skipOf, withSkip } from "../src/lib/workflows/node-form";
import { outcomeParts, skippedOf, skippedSentence, subjectHref } from "../src/lib/workflows/queue-text";

const enCopy = en.workflows as never;
const koCopy = ko.workflows as never;
const ko_ = ko.workflows;

describe("[TC-PDWEB-189] the editor gives a new issue.find the queue's defaults, and an old one is left as it was", () => {
  it("[TC-PDAUTO-660] a new node has persistent tries, a hold and a cool-down", () => {
    expect(defaultConfig("issue.find")).toEqual({ skip: { held: "workflow", maxAttempts: 3, cooldownMinutes: 30, remember: "always" } });
    expect(defaultConfig("issue.find").skip).not.toBe(ISSUE_SKIP_DEFAULT);
    const rule = skipOf(defaultConfig("issue.find").skip);
    expect(withSkip(rule!, "maxAttempts", 4)).toMatchObject({ maxAttempts: 4, remember: "always" });
    const base = { schema: WORKFLOW_SCHEMA, name: "Q", inputs: [], nodes: [{ id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } }], edges: [] };
    const added = addNode(base as never, "issue.find", { position: { x: 0, y: 100 }, after: "start" });
    const node = added.definition.nodes.find((candidate) => candidate.id === added.id);
    expect(node?.config.skip).toEqual({ held: "workflow", maxAttempts: 3, cooldownMinutes: 30, remember: "always" });
    expect(parseWorkflow({ ...added.definition, nodes: added.definition.nodes.map((item) => (item.id === added.id ? { ...item, config: { connection: "tracker", project: "acme/app", ...item.config } } : item)) }).ok).toBe(true);
  });

  it("the form draws skip with its own widget, and an empty box means no limit, never zero", () => {
    expect(nodeFields("issue.find").find((spec) => spec.name === "skip")?.widget).toBe("skip");
    const rule = skipOf({ held: "any", maxAttempts: 3, cooldownMinutes: 30 });
    expect(rule).toEqual({ held: "any", maxAttempts: 3, cooldownMinutes: 30 });
    expect(withSkip(rule!, "maxAttempts", undefined)).toEqual({ held: "any", cooldownMinutes: 30 });
    expect(withSkip(rule!, "cooldownMinutes", 5)).toEqual({ held: "any", maxAttempts: 3, cooldownMinutes: 5 });
    expect(skipOf(undefined)).toBeNull();
  });
});

describe("[TC-PDWEB-190] what issue.find passed over is said in a sentence, in both languages", () => {
  const skipped = { total: 3, reasons: { held: 2, attempts: 1, cooldown: 0 }, keys: [{ key: "OPS-1", reason: "held" }], leftOut: 4 };

  it("says an unheld issue passed over is not this run's issue, with its own word", () => {
    const read = skippedOf({ skipped: { total: 1, reasons: { subject: 1 }, keys: [{ key: "A-2", reason: "subject" }], leftOut: 0 } });
    expect(read?.reasons.subject).toBe(1);
    expect(skippedSentence(read as never, enCopy)).toBe(`Passed over 1: ${en.workflows.skipped.reason.subject.replace("{count}", "1")}.`);
    expect(skippedSentence(read as never, koCopy)).toContain(ko_.skipped.reason.subject.replace("{count}", "1"));
  });

  it("says the search stopped at its bound, read from the stored output, and not when it did not", () => {
    const stored = { found: false, skipped: { total: 90, reasons: { held: 90 }, keys: [], leftOut: 0, boundReached: true } };
    const read = skippedOf(stored);
    expect(read?.boundReached).toBe(true);
    const sentence = skippedSentence(read as never, enCopy) ?? "";
    expect(sentence).toContain("Looked at the first 90 issues only, and there may be more.");
    expect(skippedSentence(skippedOf({ skipped: { ...stored.skipped, boundReached: undefined } }) as never, enCopy) ?? "").not.toContain("first 90");
    expect(skippedSentence(read as never, koCopy)).toContain(ko_.skipped.boundReached.replace("{count}", "90"));
  });

  it("says the counts per reason, leaves out a zero, and says what was kept out of the search", () => {
    expect(skippedSentence(skipped as never, enCopy)).toBe("Passed over 3: 2 held by another run, 1 tried too often. 4 more were kept out of the search.");
    const ko = skippedSentence(skipped as never, koCopy) ?? "";
    // From the catalogue, not a quoted string: the reasons are the catalogue's own words with the counts put in.
    expect(ko).toContain(ko_.skipped.reason.held.replace("{count}", "2"));
    expect(ko).toContain(ko_.skipped.reason.attempts.replace("{count}", "1"));
    expect(ko).not.toContain("·");
    expect(ko).not.toContain("0");
    expect(skippedSentence({ total: 0, reasons: { held: 0, attempts: 0, cooldown: 0 }, keys: [], leftOut: 0 }, enCopy)).toBeNull();
  });

  it("reads stored output defensively: a malformed skipped block is nothing, not an error", () => {
    expect(skippedOf({ found: true })).toBeNull();
    expect(skippedOf({ skipped: "x" })).toBeNull();
    expect(skippedOf({ skipped: { total: 1, reasons: { held: 1 }, keys: [{ key: "A-1", reason: "held" }, { key: 5, reason: "held" }, { key: "B-1", reason: "nope" }] } })).toEqual({ total: 1, reasons: { held: 1, attempts: 0, cooldown: 0, subject: 0, created: 0 }, keys: [{ key: "A-1", reason: "held" }], leftOut: 0 });
  });
});

describe("[TC-PDWEB-191] the workflow list shows last week's outcomes as quiet numbers", () => {
  it("only what is not zero, nothing at all for a workflow that did not run", () => {
    expect(outcomeParts({ succeeded: 8, failed: 0, cancelled: 2, handedOver: 3 }, enCopy)).toEqual([`8 ${en.workflows.status.succeeded}`, `2 ${en.workflows.status.cancelled}`, `3 ${en.workflows.status["handed-over"]}`]);
    expect(outcomeParts({ succeeded: 0, failed: 0, cancelled: 0, handedOver: 0 }, enCopy)).toEqual([]);
    expect(outcomeParts(undefined, enCopy)).toEqual([]);
    expect(outcomeParts({ succeeded: 1, failed: 0, cancelled: 0, handedOver: 0 }, koCopy)[0]).toMatch(/^\S+ 1$/);
  });
});

describe("[TC-PDWEB-192] a subject is a link only when it is a web address", () => {
  it("accepts http and https, refuses the rest, and never throws on text", () => {
    expect(subjectHref("https://tracker.example/OPS-1")).toBe("https://tracker.example/OPS-1");
    expect(subjectHref("javascript:alert(1)")).toBeNull();
    expect(subjectHref("not a url")).toBeNull();
    expect(subjectHref(null)).toBeNull();
  });
});
