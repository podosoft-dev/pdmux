/**
 * Answers of `GET /workflows/:id/issues`, `…/issues/moves` and `POST …/issues/forget`, typed by the web's copy of the
 * contract (`src/lib/workflows/workflow-issues-contract.ts`). The unit tests and the browser specs read these and nothing
 * else, so the API's real answers can be put beside them.
 *
 * Three cases each: a FULL one (12 values, 20 moves, a run that holds it), a LONG one (the longest key, title, stage name
 * and value the server takes) and a FAILED one (a refused move, an issue that could not be put back, a value and a run
 * this reader is not told about).
 *
 * `fakeIssues` answers as the server has to: it searches, filters and pages over ALL issues, refuses what a person may not
 * do with the server's codes, and leaves a team's reader without the tracker's accounts.
 */
import type { IssueForgotten, IssueMove, IssuePage, IssueRecord } from "../src/lib/workflows/workflow-issues-contract";

/** The moment the answers are read at: every time below is told from it. */
export const READ_AT = Date.parse("2026-12-20T03:00:00.000Z");
const before = (minutes: number): string => new Date(READ_AT - minutes * 60_000).toISOString();
const run = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** The definition's `issues` block: four stages, the last for people only, and the names a value may have. */
export const ISSUES_BLOCK = {
  state: ["judged", "watch"],
  stages: [
    { id: "waiting", label: "Waiting", jira: { statuses: ["10001"] }, github: { state: "open" } },
    { id: "working", label: "Working", jira: { statuses: ["3"] }, github: { state: "open", label: "in progress" } },
    { id: "review", label: "In review", jira: { statuses: ["10002"] }, github: { state: "open", label: "in review" } },
    { id: "done", label: "Done", peopleOnly: true, jira: { statuses: ["10003"] }, github: { state: "closed" } },
  ],
} as const;

const twelve = ["judged", "watch", "branch", "lastReply", "reviewer", "attemptNote", "epic", "handedTo", "plan", "pullRequest", "summary", "zone"];
const values: Record<string, string> = {
  judged: "10412",
  watch: "true",
  branch: "fix/export-timezone",
  lastReply: "10409",
  reviewer: "lee",
  attemptNote: "The export writes the server's zone instead of the site's",
  epic: "OPS-3",
  handedTo: "kim",
  plan: "approved",
  pullRequest: "418",
  // 300 characters: more than the list of values shows at once.
  summary: "The report page reads the time in the server's zone. ".repeat(6).slice(0, 300),
  zone: "Asia/Seoul",
};

/** 12 values with when and by which run each was written, a stage, tries of every kind and a run that holds it. */
export const FULL: IssueRecord = {
  subject: { key: "OPS-12", url: "https://tracker.example.com/browse/OPS-12", title: "The exported report shows times in the wrong zone" },
  state: Object.fromEntries(twelve.map((name) => [name, values[name] ?? ""])),
  written: Object.fromEntries(twelve.map((name, at) => [name, { at: before(15 + at * 190), runId: run(100 + (at % 4)), ...(at === 11 ? { runKept: false } : {}) }])),
  tries: { succeeded: 1, failed: 2, cancelled: 0, "handed-over": 1, lastEndAt: before(130) },
  stage: { id: "working", seenAt: before(125) },
  claim: { runId: run(100), from: "waiting" },
  giveBack: null,
  lastRun: { id: run(100), status: "running", finishedAt: null },
  updatedAt: before(15),
};

/** The longest of everything, with a character outside the basic plane where the list of values cuts (after 160). */
export const LONG: IssueRecord = {
  subject: {
    key: `an-organization-with-a-long-name/${"a-repository-with-a-long-name-".repeat(5)}x#12345`,
    url: "https://tracker.example.com/long",
    title: "When a person exports the report of a whole year while another export of the same site is still under way, the second file has the first one's name and replaces it without a word 🧭",
  },
  state: { [`n${"a".repeat(31)}`]: `${"x".repeat(159)}🧭${"y".repeat(340)}`, judged: "10412", watch: "true", reviewer: "lee" },
  tries: null,
  stage: { id: "a-stage-that-is-not-defined-now", seenAt: before(60 * 24 * 40) },
  claim: null,
  giveBack: null,
  lastRun: { id: run(7), status: "handed-over", finishedAt: before(60 * 24 * 12) },
  updatedAt: before(60 * 24 * 12),
};

/** A run that failed, an issue that could not be put back, a value this reader may not see, and no title or web address. */
export const FAILED: IssueRecord = {
  subject: { key: "OPS-31", url: "javascript:alert(1)", title: null },
  state: { judged: null },
  tries: { succeeded: 0, failed: 3, cancelled: 1, "handed-over": 0, lastEndAt: before(200) },
  stage: { id: "working", seenAt: before(200) },
  claim: null,
  giveBack: { state: "left", code: "ISSUE_TRANSITION_REFUSED", nextAt: null },
  lastRun: null,
  updatedAt: before(200),
};

/** Forty issues of every stage and end, the one that changed last first; FULL leads, LONG and FAILED are among them. */
export const FORTY: IssueRecord[] = [
  FULL,
  ...Array.from({ length: 39 }, (_, at): IssueRecord => {
    const n = at + 13;
    if (at === 2) return FAILED;
    if (at === 5) return LONG;
    const stage = ["waiting", "working", "review", "done"][at % 4] ?? "waiting";
    return {
      subject: { key: `OPS-${n === 31 ? 99 : n}`, url: `https://tracker.example.com/browse/OPS-${n}`, title: at % 7 === 3 ? null : ["Login asks twice after a password change", "The weekly mail is sent on the wrong day", "Uploading a large picture ends at 99%", "Search finds nothing for names with a space"][at % 4] },
      state: at % 5 === 4 ? {} : { judged: String(10_300 + at), ...(at % 2 ? { watch: "true" } : {}) },
      tries: at % 3 ? { succeeded: 1, failed: at % 2, cancelled: 0, "handed-over": 0, lastEndAt: before(240 + at * 300) } : null,
      stage: at % 11 === 6 ? null : { id: stage, seenAt: before(230 + at * 300) },
      claim: null,
      giveBack: null,
      lastRun: at % 9 === 8 ? null : { id: run(200 + at), status: at % 6 === 1 ? "failed" : at % 6 === 4 ? "cancelled" : "succeeded", finishedAt: before(240 + at * 300) },
      updatedAt: before(240 + at * 300),
    };
  }),
];

const move = (id: number, fields: Partial<IssueMove>): IssueMove => ({
  id: run(9000 + id), runId: run(100), stepId: run(8000 + id), kind: "move", status: "done", fromStage: "waiting", toStage: "working",
  assigneeBefore: null, assigneeAfter: null, code: null, createdAt: before(125 + id * 400), endedAt: before(125 + id * 400), ...fields,
});

/** FULL's record: 20 moves of every kind, one refused, one left, one that waits for its answer. The oldest first, as a table gives them without an order. */
export const FULL_MOVES: IssueMove[] = [
  move(0, { kind: "claim" }),
  move(1, { kind: "seen", runId: null, stepId: null, fromStage: "review", toStage: "waiting" }),
  move(2, { status: "refused", code: "ISSUE_TRANSITION_REFUSED", fromStage: "working", toStage: "review" }),
  move(3, { kind: "give-back", status: "left", fromStage: "working", toStage: "waiting" }),
  move(4, { status: "sending", endedAt: null, fromStage: "working", toStage: "review" }),
  move(5, { fromStage: "working", toStage: "working", assigneeBefore: null, assigneeAfter: "5b10ac8d82e05b22cc7d4ef5" }),
  move(6, { kind: "give-back", fromStage: "working", toStage: "waiting" }),
  move(7, { runKept: false }),
  ...Array.from({ length: 12 }, (_, at) => move(8 + at, { runId: run(101 + (at % 3)), kind: at % 4 === 0 ? "claim" : "move", fromStage: at % 2 ? "working" : "waiting", toStage: at % 2 ? "review" : "working" })),
].toReversed();

/** What a member who reads the workflow through a team share gets: the same without the tracker's accounts. */
export function forTeam(moves: readonly IssueMove[]): IssueMove[] {
  return moves.map(({ assigneeBefore: _before, assigneeAfter: _after, ...rest }) => rest);
}

/** One page over every issue, as the route has to answer: part of a key without regard to case, one stage, and a cursor. */
export function pageOf(issues: readonly IssueRecord[], asked: URLSearchParams): IssuePage {
  const search = (asked.get("search") ?? "").toLowerCase();
  const stage = asked.get("stage");
  const limit = Number(asked.get("limit") ?? 50);
  const fits = issues.filter((issue) => issue.subject.key.toLowerCase().includes(search) && (!stage || issue.stage?.id === stage));
  const start = Number(asked.get("cursor") ?? 0);
  return { issues: fits.slice(start, start + limit), total: fits.length, cursor: start + limit < fits.length ? String(start + limit) : null };
}

/** The route that forgets: what is left about the issue, or the code it refuses with. */
export function forget(issues: IssueRecord[], body: { subject: string; names?: string[] }): { status: 200; body: IssueForgotten } | { status: 404 | 409; code: string } {
  const at = issues.findIndex((issue) => issue.subject.key === body.subject);
  const issue = issues[at];
  if (!issue) return { status: 404, code: "ISSUE_MEMORY_NOT_FOUND" };
  if (!body.names) {
    if (issue.claim) return { status: 409, code: "ISSUE_CLAIM_OPEN" };
    issues.splice(at, 1);
    return { status: 200, body: { issue: null } };
  }
  const left: IssueRecord = { ...issue, state: Object.fromEntries(Object.entries(issue.state).filter(([name]) => !body.names?.includes(name))) };
  issues[at] = left;
  return { status: 200, body: { issue: left } };
}

/** The same answers with every time moved, so that what was read two hours before `READ_AT` was read two hours before `now`. */
export function readNow<T>(answers: T, now = Date.now()): T {
  return JSON.parse(JSON.stringify(answers), (_key, value: unknown) =>
    typeof value === "string" && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(value) ? new Date(Date.parse(value) + now - READ_AT).toISOString() : value) as T;
}
