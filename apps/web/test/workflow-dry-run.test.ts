import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import RunStepDetail from "../src/lib/workflows/components/run-step-detail.svelte";
import RunTimeline from "../src/lib/workflows/components/run-timeline.svelte";
import { heldBackWords, shownHeldBackKey, startedText, wouldSendCut, wouldSendOf, wouldSendRows } from "../src/lib/workflows/dry-run-view";
import { savedOf } from "../src/lib/workflows/queue-text";
import { claimLines } from "../src/lib/workflows/run-model";
import type { WorkflowStepView } from "../src/lib/workflows/types";

vi.mock("$app/state", () => ({ page: { data: { locale: "en", messages: english } } }));

const posted: Array<{ path: string; body: unknown }> = [];
vi.mock("#lib/api.js", () => ({
  api: {
    post: async (path: string, body: unknown) => {
      posted.push({ path, body });
      return { run: { id: "r1" } };
    },
  },
}));

/** What the engine keeps on a POST a dry run held back (`TC-PDFLOW-261`). */
const HTTP = {
  connection: "tracker",
  method: "POST",
  path: "/api/issues/x",
  status: null,
  headers: {},
  bytes: 0,
  truncated: false,
  text: "",
  sent: false,
  wouldSend: { kind: "http", method: "POST", path: "/api/issues/x", body: '{"title":"Crash on save","labels":["bug","ready"]}' },
};

const ISSUE = {
  key: "acme/app#5",
  url: null,
  added: [],
  removed: [],
  status: null,
  comment: null,
  sent: false,
  wouldSend: { kind: "issue", key: "acme/app#5", addLabels: ["working", "claimed"], removeLabels: [], assignee: "@me", status: null, comment: "Taking this one now" },
};

const NOTIFY = { title: "Deploy v2", sent: false, wouldSend: { kind: "notify", title: "Deploy v2", message: "It is v2", level: "warning", truncated: true } };

/** What the engine keeps on an issue.get whose save a dry run held back (`TC-PDFLOW-262`): the read, and what it would have written. */
const SAVE = {
  key: "acme/app#5",
  title: "Crash on save",
  url: "https://github.com/acme/app/issues/5",
  attachments: null,
  attachmentsOmitted: 0,
  saved: { folder: "notes/anna", issuePath: "notes/anna/issue.md", issueCut: false, files: [{ name: "1-log.txt", path: "notes/anna/attachments/1-log.txt", size: 2048, mediaType: "text/plain" }], bytes: 2460 },
  skipped: [{ name: "2-video.mp4", reason: "too-large" }],
  sent: false,
  wouldSend: {
    kind: "save",
    host: "build-2",
    folder: "notes/anna",
    files: [{ path: "issue.md", size: 412 }, { path: "attachments/1-log.txt", size: 2048 }],
    skipped: [{ name: "2-video.mp4", reason: "too-large" }],
  },
};

function step(nodeType: string, output: Record<string, unknown> | null, nodeId = "call"): WorkflowStepView {
  return {
    id: `s-${nodeId}`, nodeId, nodeType, status: "succeeded", attempt: 1, branch: null, code: null, message: null, output,
    hostId: null, waitingFor: null, deadlineAt: null, decision: null, started: true, createdAt: "2026-12-14T01:00:00.000Z",
    startedAt: "2026-12-14T01:00:00.000Z", finishedAt: "2026-12-14T01:00:01.000Z",
  };
}

describe("[TC-PDWEB-227] a step a dry run held back is read as held back, and nothing else is", () => {
  it("reads the three kinds the engine keeps, and nothing from a sent step or a stray shape", () => {
    expect(wouldSendOf(HTTP)).toEqual({ kind: "http", method: "POST", path: "/api/issues/x", body: HTTP.wouldSend.body, truncated: false });
    expect(wouldSendOf(ISSUE)).toMatchObject({ kind: "issue", key: "acme/app#5", addLabels: ["working", "claimed"], removeLabels: [] });
    expect(wouldSendOf(NOTIFY)).toEqual({ kind: "notify", title: "Deploy v2", message: "It is v2", level: "warning", truncated: true });
    // A real answer, a failure that sent nothing, and shapes the engine never writes.
    expect(wouldSendOf({ connection: "tracker", method: "POST", status: 201, json: {} })).toBeNull();
    expect(wouldSendOf({ code: "HTTP_PRIVATE_ADDRESS", sent: false })).toBeNull();
    expect(wouldSendOf({ sent: false, wouldSend: { kind: "shell", command: "rm" } })).toBeNull();
    expect(wouldSendOf({ sent: true, wouldSend: HTTP.wouldSend })).toBeNull();
    expect(wouldSendOf(null)).toBeNull();
    // Of a held-back step's own output only the connection is shown: the rest is an answer that never came.
    expect(Object.keys(HTTP).filter((key) => shownHeldBackKey(key, "http"))).toEqual(["connection"]);
    // A held-back save read the issue for real: its fields stay, only the dry fields go.
    expect(wouldSendOf(SAVE)).toEqual({ kind: "save", host: "build-2", folder: "notes/anna", files: SAVE.wouldSend.files, skipped: [{ name: "2-video.mp4", reason: "too-large" }], truncated: false });
    expect(Object.keys(SAVE).filter((key) => shownHeldBackKey(key, "save"))).toEqual(["key", "title", "url", "attachments", "attachmentsOmitted"]);
    expect(wouldSendOf({ ...SAVE, wouldSend: { kind: "save", files: [] } })).toBeNull();
  });

  it("[TC-PDFLOW-342] a held-back save's would-be answer is not said as a save, and its rows are said once", () => {
    // The same `saved` a real save keeps: said as saved there, and not here, where nothing was written.
    expect(savedOf(SAVE)).toBeNull();
    expect(savedOf({ ...SAVE, sent: undefined, wouldSend: undefined })).toMatchObject({ folder: "notes/anna", files: 1 });
    expect(Object.keys(SAVE).filter((key) => shownHeldBackKey(key, "save"))).not.toContain("saved");
  });
});

describe("[TC-PDFLOW-445] a dry run's save lists files it did not download, with size not known where the tracker declares none", () => {
  it("reads a null size as a file and says so in both languages", () => {
    const kept = { ...SAVE, wouldSend: { ...SAVE.wouldSend, files: [{ path: "issue.md", size: 412 }, { path: "attachments/1-log.txt", size: null }] } };
    const view = wouldSendOf(kept)!;
    expect(view).toMatchObject({ kind: "save", files: [{ path: "issue.md", size: 412 }, { path: "attachments/1-log.txt", size: null }] });
    const files = (copy: typeof english.workflows): string => wouldSendRows(view, copy).find((row) => row.key === "files")!.text;
    expect(files(english.workflows)).toContain(`attachments/1-log.txt (${english.workflows.dryRun.sizeUnknown})`);
    expect(files(korean.workflows)).toContain(`attachments/1-log.txt (${korean.workflows.dryRun.sizeUnknown})`);
    expect(english.workflows.dryRun.sizeUnknown).toBe("size not known");
  });
});

describe("[TC-PDWEB-228] what would have been sent reads as fields, not as a JSON line", () => {
  it("indents a JSON body, keeps any other body as written, and leaves out what is empty", () => {
    const http = wouldSendRows(wouldSendOf(HTTP)!, english.workflows);
    expect(http.map((row) => [row.label, row.block])).toEqual([["Request", false], ["Body", true]]);
    expect(http[0]?.text).toBe("POST /api/issues/x");
    expect(http[1]?.text).toBe('{\n  "title": "Crash on save",\n  "labels": [\n    "bug",\n    "ready"\n  ]\n}');
    // A body cut short is not JSON any more: shown as it would have gone.
    const cut = wouldSendOf({ ...HTTP, wouldSend: { ...HTTP.wouldSend, body: '{"title":"Cra', truncated: true } })!;
    expect(wouldSendRows(cut, english.workflows)[1]?.text).toBe('{"title":"Cra');
    expect(wouldSendCut(cut, english.workflows)).toBe(english.workflows.dryRun.cut);
    expect(wouldSendCut(wouldSendOf(HTTP)!, english.workflows)).toBeNull();

    const issue = wouldSendRows(wouldSendOf(ISSUE)!, english.workflows);
    expect(issue.map((row) => [row.key, row.text])).toEqual([["issue", "acme/app#5"], ["addLabels", "working, claimed"], ["assignee", "@me"], ["comment", "Taking this one now"]]);
    expect(wouldSendRows(wouldSendOf(ISSUE)!, korean.workflows).find((row) => row.key === "assignee")?.label).toBe(korean.workflows.dryRun.rows.assignee);
    // A change that leaves the assignee alone, and a step kept before the assignee was recorded, have no such row.
    for (const assignee of [null, undefined]) {
      const kept = wouldSendOf({ ...ISSUE, wouldSend: { ...ISSUE.wouldSend, assignee } })!;
      expect(wouldSendRows(kept, english.workflows).map((row) => row.key)).toEqual(["issue", "addLabels", "comment"]);
    }
    const notify = wouldSendRows(wouldSendOf(NOTIFY)!, korean.workflows);
    expect(notify.map((row) => [row.label, row.text])).toEqual([
      [korean.workflows.dryRun.rows.title, "Deploy v2"],
      [korean.workflows.dryRun.rows.message, "It is v2"],
      [korean.workflows.dryRun.rows.level, korean.workflows.values.level.warning],
    ]);
  });
});

describe("[TC-PDWEB-229] the run page says a step was not sent, in the timeline and in the step", () => {
  it("puts the sentence on held-back steps only, and the step shows what it would have sent instead of its raw output", () => {
    const now = Date.parse("2026-12-14T01:10:00Z");
    const steps = [step("http.request", HTTP, "call"), step("http.request", { connection: "tracker", method: "GET", status: 200, json: { ok: true } }, "read")];
    const timeline = render(RunTimeline, { props: { steps, definition: null, selected: null, now, onSelect: () => undefined } }).body;
    expect(timeline.match(/data-testid="workflow-timeline-not-sent"/g)).toHaveLength(1);
    expect(timeline).toContain(english.workflows.dryRun.notSent);
    const entries = [...timeline.matchAll(/data-testid="workflow-timeline-entry" data-node-id="([a-z]+)"[\s\S]*?<\/button>/g)];
    expect(entries.find((entry) => entry[1] === "call")?.[0]).toContain("workflow-timeline-not-sent");
    expect(entries.find((entry) => entry[1] === "read")?.[0]).not.toContain("workflow-timeline-not-sent");

    const detail = render(RunStepDetail, { props: { step: steps[0]!, node: null, session: null, now } }).body;
    expect(detail).toContain('data-testid="workflow-step-not-sent"');
    expect(detail).toContain('data-testid="workflow-step-would-send" data-kind="http"');
    expect(detail).toContain("POST /api/issues/x");
    expect(detail).toContain(`"title": "Crash on save"`);
    // Wrapped at word boundaries, never in the middle of a word.
    expect(detail).toMatch(/<pre class="[^"]*\bbreak-words\b[^"]*">\{/);
    expect(detail).not.toMatch(/<pre class="[^"]*\bbreak-all\b[^"]*">\{/);
    // The raw output keeps the connection and drops the empty answer and the dry fields.
    const raw = detail.slice(detail.indexOf('data-testid="workflow-step-output"'));
    expect(raw).toContain("connection");
    for (const key of ["wouldSend", ">sent<", ">headers<", ">bytes<"]) expect(raw, key).not.toContain(key);

    const sent = render(RunStepDetail, { props: { step: steps[1]!, node: null, session: null, now } }).body;
    expect(sent).not.toContain("workflow-step-not-sent");
    expect(sent).not.toContain("workflow-step-would-send");
  });

  it("a held-back save says it wrote nothing to the host, keeps the issue it read, and lists what it would have saved", () => {
    const now = Date.parse("2026-12-14T01:10:00Z");
    const saved = step("issue.get", SAVE, "read");
    const timeline = render(RunTimeline, { props: { steps: [saved], definition: null, selected: null, now, onSelect: () => undefined } }).body;
    expect(timeline).toContain(english.workflows.dryRun.notSaved);
    const detail = render(RunStepDetail, { props: { step: saved, node: null, session: null, now } }).body;
    expect(detail).toContain(english.workflows.dryRun.notSaved);
    expect(detail).toContain(english.workflows.dryRun.wouldSave);
    expect(detail).not.toContain(english.workflows.dryRun.notSent);
    expect(detail).toContain('data-testid="workflow-step-would-send" data-kind="save"');
    expect(detail).toContain("notes/anna");
    expect(detail).toContain("attachments/1-log.txt (2.0 KB)");
    expect(detail).toContain("2-video.mp4");
    // The issue was read for real: its title is in the output, the dry fields are not.
    const raw = detail.slice(detail.indexOf('data-testid="workflow-step-output"'));
    expect(raw).toContain("Crash on save");
    for (const key of ["wouldSend", ">sent<"]) expect(raw, key).not.toContain(key);
    const rows = wouldSendRows(wouldSendOf(SAVE)!, english.workflows as never);
    expect(rows.map((row) => row.key)).toEqual(["host", "folder", "files", "left"]);
    expect(wouldSendRows(wouldSendOf(SAVE)!, korean.workflows as never).map((row) => row.label)).toEqual([korean.workflows.dryRun.rows.host, korean.workflows.dryRun.rows.folder, korean.workflows.dryRun.rows.files, korean.workflows.dryRun.rows.left]);
  });
});

describe("[TC-PDWEB-230] starting a dry run asks the API for one, in both languages", () => {
  it("sends dryRun only when the switch is on, and says the started run is a dry run", async () => {
    const { workflowsApi } = await import("../src/lib/workflows/api");
    await workflowsApi.run("w1", { title: "x" }, { dryRun: true });
    await workflowsApi.run("w1", { title: "x" });
    expect(posted).toEqual([
      { path: "/workflows/w1/runs", body: { inputs: { title: "x" }, dryRun: true } },
      { path: "/workflows/w1/runs", body: { inputs: { title: "x" } } },
    ]);
    expect(startedText(true, english.workflows)).toBe(english.workflows.dryRun.started);
    expect(startedText(false, english.workflows)).toBe(english.workflows.run.started);
  });

  it("has every word in English and Korean, and says what still runs for real", () => {
    const keys = (value: unknown, prefix = ""): string[] =>
      typeof value === "object" && value !== null ? Object.entries(value).flatMap(([key, inner]) => keys(inner, `${prefix}.${key}`)) : [prefix];
    expect(keys(korean.workflows.dryRun)).toEqual(keys(english.workflows.dryRun));
    for (const text of [english.workflows.dryRun.stillReal, english.workflows.dryRun.switchHint]) expect(text.length).toBeGreaterThan(40);
    expect(english.workflows.dryRun.stillReal).toMatch(/would save to a host/);
    expect(english.workflows.dryRun.stillReal).toMatch(/does not stop what runs on the host/);
    expect(english.workflows.dryRun.stillReal).toMatch(/coding CLIs run/);
    // Korean in plain words: no middle dot joining words.
    expect(JSON.stringify(korean.workflows.dryRun)).not.toContain("·");
  });
});

describe("[TC-PDFLOW-345] a claim step a dry run held back says it set or released nothing, and what it would have", () => {
  const SET = {
    claimId: null, repo: "acme/app", issue: "PD-7", branch: null, paths: ["src/lib/**", "docs/**"], stage: "implement", created: null, changed: null, adopted: null,
    overlaps: [{ claimId: "c7", repo: "acme/app", issue: "PD-3", branch: null, stage: "plan", session: "w7", host: "build-2", pairs: [{ mine: "src/lib/**", theirs: "src/**" }], truncated: false }],
    overlapCount: 1,
    sent: false,
    wouldSend: { kind: "claim", action: "set", repo: "acme/app", issue: "PD-7", branch: null, paths: ["src/lib/**", "docs/**"], stage: "implement" },
  };
  const RELEASE = { released: [], kept: 0, sent: false, wouldSend: { kind: "claim", action: "release", repo: null } };

  it("reads both, in both languages, and says the comparison it made, not a claim it did not set", () => {
    const set = wouldSendOf(SET)!;
    const release = wouldSendOf(RELEASE)!;
    for (const catalogue of [english, korean]) {
      const copy = catalogue.workflows as typeof english.workflows;
      expect(heldBackWords(set, copy)).toEqual({ sentence: copy.dryRun.notClaimed, heading: copy.dryRun.wouldClaim });
      expect(heldBackWords(release, copy)).toEqual({ sentence: copy.dryRun.notReleased, heading: copy.dryRun.wouldRelease });
      expect(wouldSendRows(set, copy).map((row) => [row.key, row.text])).toEqual([["repo", "acme/app"], ["issue", "PD-7"], ["paths", "src/lib/**\ndocs/**"], ["stage", copy.values.stage.implement]]);
      expect(wouldSendRows(release, copy)).toEqual([]);
      const lines = claimLines("claim.set", SET, copy.claimRun, copy.values.stage);
      // The overlap was read for real; "claimed" would be untrue.
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("w7");
      expect(claimLines("claim.release", RELEASE, copy.claimRun, copy.values.stage)).toEqual([]);
    }
    // A real set still says it claimed.
    expect(claimLines("claim.set", { ...SET, sent: undefined, wouldSend: undefined, adopted: false }, english.workflows.claimRun, english.workflows.values.stage)[0]).toContain("Claimed acme/app");
    expect(wouldSendOf({ ...SET, wouldSend: { kind: "claim", action: "lock" } })).toBeNull();
  });
});

describe("[TC-PDFLOW-479] a dry run's held-back tags are read and worded, in both languages", () => {
  const TAGS = { tags: ["plan", "\u202egnp.exe\u202c"], sent: false, wouldSend: { kind: "tags", tags: ["plan", "\u202egnp.exe\u202c"] } };

  it("[TC-PDFLOW-479] says the tags were not set, lists what they would be with each isolated, and reads no stray shape", () => {
    const view = wouldSendOf(TAGS)!;
    expect(view).toMatchObject({ kind: "tags", tags: ["plan", "\u202egnp.exe\u202c"] });
    for (const catalogue of [english, korean]) {
      const copy = catalogue.workflows as typeof english.workflows;
      expect(heldBackWords(view, copy)).toEqual({ sentence: copy.dryRun.notTagged, heading: copy.dryRun.wouldTag });
      expect(copy.dryRun.notTagged).not.toBe(copy.dryRun.notSent);
      const [row] = wouldSendRows(view, copy);
      expect(row?.label).toBe(copy.dryRun.rows.tags);
      expect(row?.text).toBe("\u2068plan\u2069\n\u2068\u202egnp.exe\u202c\u2069");
    }
    expect(wouldSendOf({ ...TAGS, sent: true })).toBeNull();
  });
});
