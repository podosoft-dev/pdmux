import { afterEach, describe, expect, it } from "bun:test";

import { engineFlow, engineHarness, HOST, OWNER, type EngineHarness } from "./engine.fixture";
import type { WorkflowStep } from "./workflow.entity";

/**
 * What a tracker, another server or the host of a session answers when the step that asked is over already: after its time limit, a
 * cancel, a person's "skip" or a person's "try again". A command's answer is in `exec-late-answer.spec.ts`.
 */
const open: EngineHarness[] = [];
afterEach(async () => {
  for (const h of open.splice(0)) await h.close();
});
type Json = Record<string, unknown>;
const by = { id: OWNER.id, name: OWNER.name, person: true };
const after: Json = { id: "after", type: "host.exec", config: { hostId: HOST, command: "after" } };
const pick: Json = { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } };
const answerOf = (json: unknown): Json => ({ status: 200, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(json)), truncated: false, address: "203.0.113.1" });
const issue = (title: string): Json => ({ number: 5, title, body: "", html_url: "https://github.com/acme/app/issues/5", state: "open", user: { login: "octo" }, labels: [], assignees: [], created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z" });

interface Kind {
  node: Json;
  first: Json[];
  /** The edge the step leaves by when it has its answer, and the branch a person names to pass it. */
  when?: string;
  answer(said: string): Json;
  /** What the step holds of that answer once it has looked at it. */
  holds(said: string): Json;
  /** The audit's entry of an answer. */
  audited: string | null;
}
const KINDS: Array<[string, Kind]> = [
  ["a tracker", {
    node: { id: "work", type: "issue.get", config: { connection: "tracker", issue: "acme/app#5", comments: 0 }, timeoutMs: 5_000 },
    first: [], answer: (said) => answerOf(issue(said)), holds: (said) => ({ title: said }), audited: "workflow.issue",
  }],
  ...[false, true].map((skip): [string, Kind] => [skip ? "a search with a hold" : "a search", {
    node: { id: "work", type: "issue.find", config: { connection: "tracker", project: "acme/app", ...(skip ? { skip: { held: "any" } } : {}) }, timeoutMs: 5_000 },
    first: [], when: "found", answer: (said) => answerOf([issue(said)]), holds: (said) => ({ found: true, title: said }), audited: "workflow.issue",
  }]),
  ["another server", {
    node: { id: "work", type: "http.request", config: { connection: "api", method: "GET", path: "/x" }, timeoutMs: 5_000 },
    first: [], answer: (said) => answerOf({ said }), holds: (said) => ({ status: 200, json: { said } }), audited: "workflow.http",
  }],
  ["the host of a session", {
    node: { id: "work", type: "session.check", config: { rules: [{ id: "mine", kind: "git", test: "clean" }], timeoutSec: 30 } },
    first: [pick], when: "pass", answer: () => ({ commandId: "x", sent: true, code: "ok", message: "", verdicts: [{ id: "mine", passed: true, reason: "clean", count: 0 }] }),
    holds: () => ({}), audited: null,
  }],
];

/** A run whose step `work` has asked and waits; `late(n)` is the answer to the `n`th question, however the step stands then. */
async function asking({ node, first, when, answer }: Kind, cleanup = false) {
  const h = await engineHarness({ moving: true });
  open.push(h);
  const answers: Array<(said: Json) => void> = [];
  const ask = () => new Promise((resolve) => answers.push(resolve));
  const resolve = async (_organizationId: string, name: string) => ({ id: "c1", name, kind: name === "tracker" ? "github" : "http", methods: ["GET"], headers: {}, internal: false, deployment: null, target: { origin: "https://api.github.com", basePath: "" } });
  // A GitHub account lookup is separate from the delayed issue request.
  const http = async ({ url }: { url: URL }): Promise<unknown> => url.pathname === "/user" ? answerOf({ login: "bot" }) : ask();
  Object.assign(h.engine["deps"], { connections: { resolve }, http, checks: { run: ask } });
  const { steps } = h.engine["deps"].repos;
  const update = steps.update.bind(steps);
  let [heard, written] = [0, 0];
  steps.update = async (where, patch) => {
    const { output, status } = patch as { output?: Json; status?: string };
    const isAnswer = status === undefined && (output?.result ?? output?.check) !== undefined;
    if (isAnswer) heard++;
    const moved = await update(where, patch);
    if (isAnswer) written++;
    return moved;
  };
  const all = [...first, node];
  const path = [...all, after].map((to, at): [string, string, string?] => [at === 0 ? "start" : String(all[at - 1]!.id), String(to.id), ...(to === after && when ? [when] as [string] : [] as [])]);
  // What a clean-up comes after.
  const suite: Json = { id: "suite", type: "host.exec", config: { hostId: HOST, command: "suite" } };
  const raw = cleanup
    ? engineFlow([suite, { id: "clean", type: "cleanup.start", config: {} }, ...all, after], [["start", "suite"], ["clean", path[0]![1]], ...path.slice(1)])
    : engineFlow([...all, after], path);
  const { runId } = await h.start(raw);
  if (cleanup) await h.answerExec(0, { exitCode: 1 });
  const row = async (): Promise<WorkflowStep> => (await h.steps(runId)).get("work")!;
  expect(await row()).toMatchObject({ status: "waiting", attempt: 0 });
  expect(answers).toHaveLength(1);
  return {
    h, runId, row, answers,
    async late(index: number, said: string) {
      const before = heard;
      answers[index]!(answer(said));
      for (let tries = 0; tries < 500 && (heard === before || written < heard); tries++) await Bun.sleep(2);
      expect([heard, written]).toEqual([before + 1, before + 1]);
      // Its audit row, and the look it may ask for, come right after.
      await Bun.sleep(5);
      await h.drain();
    },
    async timeOver() {
      h.clock.now = (await row()).deadlineAt!.getTime() + 60_000;
      await h.engine.sweep();
      await h.drain();
    },
  };
}
type Asking = Awaited<ReturnType<typeof asking>>;

const cancelled = async ({ h, runId }: Asking): Promise<void> => {
  await h.engine.cancel(await h.run(runId), by);
  await h.drain();
};
const skipped = async (a: Asking, branch?: string): Promise<void> => {
  await a.timeOver();
  const run = await a.h.run(a.runId);
  await a.h.engine.skipStep(run, await a.row(), run.revision, by, [], branch);
  await a.h.drain();
};

describe("an answer that comes when the step that asked is over", () => {
  it.each(KINDS.flatMap(([name, kind]) => (["failed", "skipped", "cancelled"] as const).map((end) => [name, end, kind] as const)))("[TC-PDAUTO-685] of %s changes nothing of a step that is %s, and starts nothing", async (_name, end, kind) => {
    // A request without an answer is a person's to settle, and only a clean-up's fails.
    const asked = await asking(kind, end === "failed" && kind.audited === "workflow.http");
    if (end === "cancelled") await cancelled(asked);
    else if (end === "skipped") await skipped(asked, kind.when);
    else await asked.timeOver();
    const { h, runId, row, late } = asked;
    const [step, run, sent] = [await row(), await h.run(runId), h.execs.length];
    expect(step.status).toBe(end);
    expect(step.output).toBeNull();
    await late(0, "late");
    expect(await row()).toEqual(step);
    expect(await h.run(runId)).toEqual(run);
    expect(h.execs).toHaveLength(sent);
    // What was asked of another system is in the audit, whatever became of the step.
    if (kind.audited) expect(h.audits.filter(({ action }) => action === kind.audited)).toHaveLength(1);
  });

  it.each(KINDS)("[TC-PDAUTO-685] of %s is not taken for the answer to a later attempt", async (_name, kind) => {
    const asked = await asking(kind);
    const { h, runId, row, late, answers } = asked;
    await asked.timeOver();
    const run = await h.run(runId);
    await h.engine.retryStep(run, await row(), run.revision, by);
    await h.drain();
    const again = await row();
    expect(again).toMatchObject({ status: "waiting", attempt: 1, output: null });
    expect(answers).toHaveLength(2);
    await late(0, "late");
    expect(await row()).toEqual(again);
    expect((await h.run(runId)).subjectKey).toBeNull();
    expect(h.execs).toHaveLength(0);
    await late(1, "in time");
    expect(await row()).toMatchObject({ status: "succeeded", attempt: 1, output: kind.holds("in time") });
    if (kind.audited === "workflow.issue") expect((await h.run(runId)).subjectKey).toBe("acme/app#5");
    expect(h.execs).toHaveLength(1);
  });

  it("[TC-PDAUTO-685] is there for the person who is asked what became of a request", async () => {
    const { h, row, late, timeOver } = await asking(KINDS.find(([, kind]) => kind.audited === "workflow.http")![1]);
    await timeOver();
    const step = await row();
    expect(step).toMatchObject({ status: "needs-attention", code: "HTTP_UNCONFIRMED", output: null });
    await late(0, "late");
    expect(await row()).toMatchObject({ status: "needs-attention", code: "HTTP_UNCONFIRMED", message: step.message, output: { result: { status: 200 } } });
    expect(h.execs).toHaveLength(0);
  });
});
