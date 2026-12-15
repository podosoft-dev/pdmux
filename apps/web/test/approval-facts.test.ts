/**
 * An approval's facts and named approvers as the web reads and edits them
 * (src/lib/workflows/approval-facts.ts).
 */
import { APPROVAL_APPROVERS_MAX, APPROVAL_FACTS_MAX } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import { approverIds, factEditRows, factRows, factsOf, leftApprovers, namesApprovers, withApproverAdded, withFactAdded, withoutApprovers } from "../src/lib/workflows/approval-facts";

describe("approval facts on the card", () => {
  it("keeps a fact whose template named nothing, and drops what is not a fact", () => {
    const facts = factsOf([
      { label: "Verdict", value: "pass" },
      { label: "Branch", value: null },
      { label: "", value: "x" },
      { label: "Size", value: 3 },
      "text",
    ]);
    expect(facts).toEqual([
      { label: "Verdict", value: "pass" },
      { label: "Branch", value: null },
    ]);
    expect(factsOf(undefined)).toEqual([]);
  });

  it("picks the label in the reader's language and words an empty value as not given", () => {
    const facts = factsOf([
      { label: "Verdict", labels: { ko: "판정", fr: 7 }, value: "pass ✅" },
      { label: "Branch", value: null },
      { label: "Note", value: "   " },
    ]);
    expect(factRows(facts, "ko")).toEqual([
      { label: "판정", value: "pass ✅" },
      { label: "Branch", value: null },
      { label: "Note", value: null },
    ]);
    expect(factRows(facts, "en")[0]).toEqual({ label: "Verdict", value: "pass ✅" });
  });
});

describe("approval facts and approvers in the editor", () => {
  it("keeps empty rows while they are typed and stops adding at the most an approval lists", () => {
    expect(factEditRows([{ label: "", value: "" }, { label: "A", value: "x", labels: { ko: "가" } }])).toEqual([
      { label: "", value: "" },
      { label: "A", value: "x", labels: { ko: "가" } },
    ]);
    let rows = factEditRows([]);
    for (let n = 0; n < APPROVAL_FACTS_MAX + 2; n++) rows = withFactAdded(rows);
    expect(rows).toHaveLength(APPROVAL_FACTS_MAX);
  });

  it("names each approver once and at most as many as an approval names", () => {
    expect(approverIds(["a", "a", 3, "", "b"])).toEqual(["a", "b"]);
    let ids: string[] = [];
    for (let n = 0; n < APPROVAL_APPROVERS_MAX + 3; n++) ids = withApproverAdded(ids, `u${n}`);
    expect(ids).toHaveLength(APPROVAL_APPROVERS_MAX);
    expect(withApproverAdded(["u1"], "u1")).toEqual(["u1"]);
  });

  it("finds the approvers who left and removes them, dropping the key from an approval left with none", () => {
    const definition = {
      name: "w",
      nodes: [
        { id: "a", type: "approval", config: { title: "A", approvers: ["kept", "gone"] } },
        { id: "b", type: "approval", config: { title: "B", approvers: ["gone"] } },
        { id: "c", type: "delay", config: { approvers: ["other"] } },
        { id: "d", type: "approval", config: { title: "D" } },
      ],
    };
    const members = [{ id: "kept", name: "Kept" }];
    expect(namesApprovers(definition)).toBe(true);
    expect(namesApprovers({ nodes: [definition.nodes[3]!] })).toBe(false);
    expect(leftApprovers(definition, members)).toEqual(["gone"]);
    const next = withoutApprovers(definition, ["gone"]);
    expect(next.nodes.map((node) => node.config)).toEqual([
      { title: "A", approvers: ["kept"] },
      { title: "B" },
      { approvers: ["other"] },
      { title: "D" },
    ]);
    expect(next.name).toBe("w");
    expect(leftApprovers(next, members)).toEqual([]);
  });
});
