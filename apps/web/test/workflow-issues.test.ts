import { ApiError } from "@podosoft/podokit-api-client";
import { render } from "svelte/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import { workflowsApi } from "../src/lib/workflows/api";
import IssueMoves from "../src/lib/workflows/components/issue-moves.svelte";
import WorkflowIssueDetail from "../src/lib/workflows/components/workflow-issue-detail.svelte";
import { editorTab, issueAt, tabAddress } from "../src/lib/workflows/editor-tabs";
import { dealsWithIssues, findIssue, issueReadKey, issuesAddress, moveLines, readProblem, reasonWords, shownValue, stageName, stagesOf, triesParts, VALUE_SHOWN, valuesOf } from "../src/lib/workflows/issue-memory";
import type { IssueMove, IssueRecord } from "../src/lib/workflows/workflow-issues-contract";
import { FAILED, forget, forTeam, FORTY, FULL, FULL_MOVES, ISSUES_BLOCK, LONG, pageOf, READ_AT } from "./workflow-issues-answers";

const calls = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("#lib/api.js", () => ({ api: { get: calls.get, post: calls.post, put: vi.fn(), delete: vi.fn() } }));
vi.mock("$app/state", () => ({ page: { data: { locale: "en", messages: english } } }));

const copy = english.workflows.issueMemory;
const codes = english.workflows.runView.codes;
const definition = { schema: "pdmux.workflow/v1", nodes: [{ id: "find", type: "issue.find" }], issues: ISSUES_BLOCK };
const stages = stagesOf(definition);
const detail = (issue: IssueRecord, mayForget = true): string =>
  render(WorkflowIssueDetail, { props: { workflowId: "w1", issueKey: issue.subject.key, listed: issue, readAt: 1, stages, mayForget, now: READ_AT, onClose: () => {}, onForgotten: () => {} } }).body;
const count = (html: string, testId: string): number => html.split(`data-testid="${testId}"`).length - 1;

describe("[TC-PDWEB-561] the issues tab shows what a workflow remembers of each issue and lets its owner forget it", () => {
  beforeEach(() => {
    calls.get.mockReset();
    calls.post.mockReset();
  });

  it("is there for a workflow that deals with issues, whichever way the definition says it, and for no other", () => {
    expect(dealsWithIssues({ nodes: [{ type: "trigger.manual" }, { type: "issue.get" }] })).toBe(true);
    expect(dealsWithIssues({ nodes: [{ type: "subject.set" }] })).toBe(true);
    expect(dealsWithIssues({ nodes: [], issues: { state: ["judged"] } })).toBe(true);
    expect(dealsWithIssues({ nodes: [{ type: "trigger.schedule" }, { type: "host.exec" }] })).toBe(false);
    expect(dealsWithIssues(null)).toBe(false);
    const blocks = [{ id: "report", nodes: [{ type: "issue.get" }] }];
    expect(dealsWithIssues({ nodes: [], blocks })).toBe(false);
    expect(dealsWithIssues({ nodes: [{ type: "block.call", config: { block: "report" } }], blocks })).toBe(true);
  });

  it("has an address of its own, and so has each issue; another view drops the issue and keeps the rest", () => {
    const list = new URL(`http://localhost${issuesAddress("w1")}`);
    expect([editorTab(list), issueAt(list)]).toEqual(["issues", null]);
    const one = new URL(`http://localhost${issuesAddress("w1", "acme/app#12")}`);
    expect([editorTab(one), issueAt(one)]).toEqual(["issues", "acme/app#12"]);
    expect(tabAddress(one, "runs").search).toBe("?tab=runs");
    expect(tabAddress(one, "editor").search).toBe("");
    expect(tabAddress(new URL("http://localhost/workflows/w1?x=1"), "issues", "OPS-1").search).toBe("?x=1&tab=issues&issue=OPS-1");
    // An issue in the address of another view opens nothing, and a view nobody knows is the editor.
    expect(issueAt(new URL("http://localhost/workflows/w1?tab=runs&issue=OPS-1"))).toBeNull();
    expect(editorTab(new URL("http://localhost/workflows/w1?tab=nothing"))).toBe("editor");
  });

  it("asks the server to search, to filter by stage and for the next page, and names what is to be forgotten only when it is one value", async () => {
    calls.get.mockResolvedValue(pageOf(FORTY, new URLSearchParams()));
    await workflowsApi.issues("w1", { search: "acme/app#1", stage: "working", cursor: "50" });
    const asked = new URL(calls.get.mock.calls[0]?.[0] as string, "http://localhost");
    expect(asked.pathname).toBe("/workflows/w1/issues");
    expect(Object.fromEntries(asked.searchParams)).toEqual({ search: "acme/app#1", stage: "working", cursor: "50", limit: "50" });
    await workflowsApi.issues("w1");
    expect(calls.get.mock.calls[1]?.[0]).toBe("/workflows/w1/issues?limit=50");
    calls.post.mockResolvedValue({ issue: null });
    await workflowsApi.forgetIssue("w1", "OPS-12");
    await workflowsApi.forgetIssue("w1", "OPS-12", ["judged"]);
    expect(calls.post.mock.calls).toEqual([
      ["/workflows/w1/issues/forget", { subject: "OPS-12" }],
      ["/workflows/w1/issues/forget", { subject: "OPS-12", names: ["judged"] }],
    ]);
  });

  it("tells an older server from a workflow that is gone and from a failure: only the first is not an error", () => {
    expect(readProblem(new ApiError("NOT_FOUND", "no route", 404))).toBe("unsupported");
    expect(readProblem(new ApiError("WORKFLOW_NOT_FOUND", "gone", 404))).toBe("failed");
    expect(readProblem(new ApiError("INTERNAL_ERROR", "down", 500))).toBe("failed");
    expect(readProblem(new TypeError("network"))).toBe("failed");
  });

  it("finds one issue by its exact key behind those whose keys only begin like it, and says when it did not look at all of them", async () => {
    const many = Array.from({ length: 320 }, (_, at): IssueRecord => ({ ...FULL, subject: { key: `OPS-1${at + 100}`, url: null } }));
    const behind = [...many.slice(0, 70), { ...FULL, subject: { key: "OPS-1", url: null } }, ...many.slice(70, 90)];
    const read = (issues: IssueRecord[], key: string) => (cursor: string | null) => Promise.resolve(pageOf(issues, new URLSearchParams({ search: key, limit: "50", ...(cursor ? { cursor } : {}) })));
    expect(await findIssue(read(behind, "OPS-1"), "OPS-1")).toMatchObject({ state: "found", issue: { subject: { key: "OPS-1" } } });
    expect(await findIssue(read(many.slice(0, 60), "OPS-1"), "OPS-1")).toEqual({ state: "none" });
    expect(await findIssue(read(many, "OPS-1"), "OPS-1")).toEqual({ state: "unknown" });
  });

  it("shows every value by name with when and by which run, and a value this reader may not see as that, not as empty", () => {
    expect(valuesOf(FULL).map((one) => one.name)).toEqual(Object.keys(FULL.state).toSorted((a, b) => a.localeCompare(b)));
    const full = detail(FULL);
    expect(count(full, "workflow-issue-value")).toBe(12);
    expect(count(full, "workflow-issue-value-written")).toBe(12);
    expect(full).toContain("Written 15m ago");
    expect(full).toContain(copy.runGone);
    const hidden = detail(FAILED);
    expect(hidden).toContain(copy.values.hidden);
    expect(hidden).not.toContain(copy.values.none);
    expect(detail({ ...FAILED, state: {} })).toContain(copy.values.none);
  });

  it("cuts a long value between characters and offers all of it", () => {
    const value = Object.values(LONG.state)[0] ?? "";
    const cut = shownValue(value, false);
    expect(cut.cut).toBe(true);
    expect([...cut.text]).toHaveLength(VALUE_SHOWN);
    expect(cut.text.endsWith("🧭")).toBe(true);
    expect(shownValue(value, true)).toEqual({ text: value, cut: false });
    expect(shownValue("10412", false).cut).toBe(false);
    expect(count(detail(LONG), "workflow-issue-value-all")).toBe(1);
  });

  it("links the key only to a web address, and says when no run about the issue is kept", () => {
    expect(detail(FULL)).toContain('href="https://tracker.example.com/browse/OPS-12"');
    const failed = detail(FAILED);
    expect(failed).not.toContain("javascript:");
    expect(failed).toContain(copy.noRun);
    expect(triesParts(FAILED)).toEqual([{ status: "failed", count: 3 }, { status: "cancelled", count: 1 }]);
    expect(triesParts(LONG)).toBeNull();
  });

  it("offers to forget, value by value and all at once, to the owner only", () => {
    const owner = detail(FULL);
    expect(count(owner, "workflow-issue-forget-one")).toBe(12);
    expect(count(owner, "workflow-issue-forget-all")).toBe(1);
    const reader = detail(FULL, false);
    expect(reader).not.toContain("workflow-issue-forget-one");
    expect(reader).not.toContain("workflow-issue-forget-all");
  });

  it("the question says that the workflow may take the issue again, and every refusal of the route has its own sentence in both languages", () => {
    expect(copy.forget.oneWarning).toContain("may take this issue again");
    expect(copy.forget.allWarning).toContain("may take this issue again");
    for (const catalogue of [english, korean]) {
      const held = forget([structuredClone(FULL)], { subject: "OPS-12" });
      const gone = forget([], { subject: "OPS-12" });
      for (const answer of [held, gone]) {
        const code = "code" in answer ? answer.code : "";
        expect((catalogue.workflows.errors as Record<string, string>)[code], code).toBeTruthy();
      }
    }
  });
});

describe("[TC-PDWEB-563] the issues tab and a run's page say in which stage an issue was seen, when, and how it was moved", () => {
  const line = (fields: Partial<IssueMove>) => moveLines([{ ...(FULL_MOVES[0] as IssueMove), ...fields }], stages, copy, codes)[0];

  it("never shows a stage without when it was seen, and calls one it does not know unknown", () => {
    const full = detail(FULL);
    expect(full).toContain("Working");
    expect(full).toContain("seen 2h ago");
    expect(detail({ ...FULL, stage: null })).toContain(copy.stageUnknown);
    // The definition dropped the stage since: what was written down then is shown.
    expect(stageName("a-stage-that-is-not-defined-now", stages)).toBe("a-stage-that-is-not-defined-now");
    expect(stagesOf({ issues: { stages: [{ id: "x" }, { label: "no id" }, 3] } })).toEqual([{ id: "x", label: "x", peopleOnly: false }]);
    expect(stagesOf(undefined)).toEqual([]);
  });

  it("says which run holds the issue and from which stage it took it, and that it could not be put back with why", () => {
    const full = detail(FULL);
    expect(full).toContain(copy.held);
    expect(full).toContain("It took the issue from Waiting.");
    const failed = detail(FAILED);
    expect(failed).toContain(copy.giveBack.left);
    expect(failed).toContain(copy.codes.ISSUE_TRANSITION_REFUSED);
    expect(failed).not.toContain("ISSUE_TRANSITION_REFUSED");
    expect(reasonWords("A_CODE_FROM_LATER", copy, codes)).toBe(copy.codeUnknown);
  });

  it("lists the moves newest first, each with what moved it, and marks only those that did not get there", () => {
    const lines = moveLines(FULL_MOVES, stages, copy, codes);
    expect(lines).toHaveLength(20);
    expect(lines.map((one) => one.at)).toEqual(lines.map((one) => one.at).toSorted().toReversed());
    expect(lines[0]).toMatchObject({ from: "Waiting", to: "Working", why: copy.moveKind.claim, trouble: null });
    expect(lines.slice(1, 5).map((one) => one.trouble?.kind ?? null)).toEqual([null, "refused", "left", "sending"]);
    expect(lines[2]?.trouble?.reason).toBe(copy.codes.ISSUE_TRANSITION_REFUSED);
    expect(lines[3]?.trouble?.reason).toBe(copy.leftWhy);
    expect(lines[1]).toMatchObject({ why: copy.moveKind.seen, runId: null });
    expect(line({ kind: "merged-from-later", status: "half-done" })).toMatchObject({ why: null, trouble: { kind: "unknown", word: copy.moveStatus.unknown } });
  });

  it("tells a reader without the tracker's accounts nothing about the assignee, which is not the same as nobody", () => {
    const changed = moveLines(FULL_MOVES, stages, copy, codes).filter((one) => one.assignee);
    expect(changed.map((one) => one.assignee)).toEqual([{ from: null, to: "5b10ac8d82e05b22cc7d4ef5" }]);
    expect(moveLines(forTeam(FULL_MOVES), stages, copy, codes).some((one) => one.assignee)).toBe(false);
  });

  it("links a move to its run unless that run's record is deleted, and on the run's own page to none", () => {
    const lines = moveLines(FULL_MOVES, stages, copy, codes);
    const html = render(IssueMoves, { props: { lines, now: READ_AT } }).body;
    // 20 moves, one made outside pdmux and one by a run whose record is gone.
    expect(count(html, "workflow-issue-move-run")).toBe(18);
    expect(count(html, "workflow-issue-move-run-gone")).toBe(1);
    expect(html).toContain("Assignee: nobody → 5b10ac8d82e05b22cc7d4ef5");
    expect(render(IssueMoves, { props: { lines, now: READ_AT, ownRun: true } }).body).not.toContain("workflow-issue-move-run");
  });

  it("the run's page asks again when a step about the issue ended or the run did, not at every step", () => {
    const steps = [{ nodeType: "issue.find", status: "succeeded" }, { nodeType: "host.exec", status: "running" }];
    const key = issueReadKey({ status: "running", steps });
    expect(issueReadKey({ status: "running", steps: [steps[0]!, { nodeType: "host.exec", status: "succeeded" }, { nodeType: "issue.move", status: "running" }] })).toBe(key);
    expect(issueReadKey({ status: "running", steps: [...steps, { nodeType: "issue.move", status: "succeeded" }] })).not.toBe(key);
    expect(issueReadKey({ status: "failed", steps })).not.toBe(key);
  });
});
