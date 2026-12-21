import { afterEach, describe, expect, it } from "bun:test";
import type { Repository, UpdateResult } from "typeorm";

import { engineFlow, engineHarness, OWNER, type EngineHarness } from "./engine.fixture";
import { cleanEngineRuns, engineRun, flow, HOST, type EngineRun, type Json } from "./engine-run.fixture";
import { FakeGithub } from "./issue-flow.fixture";
import { attached, saving } from "./issue-save.fixture";
import type { WorkflowStep } from "./workflow.entity";

/**
 * A step whose time is over as its answer comes: from a tracker, from the host that was asked about a session, from a person. A command's
 * is in `exec-late-answer.spec.ts`.
 */
const open: EngineHarness[] = [];
afterEach(async () => {
  for (const h of open.splice(0)) await h.close();
  await cleanEngineRuns();
});
const SECOND = 1_000;
const MOMENTS = ["while the step looks", "before what it came to is written"] as const;
type Moment = (typeof MOMENTS)[number];

/**
 * Keeps back the answer that is written onto a step, and lets it come once, at `moment` of the first look after `over`. `by`: what brings
 * it, where nothing that was sent is waited for. `held`: it is kept back from now on.
 */
function lastMoment(steps: Repository<WorkflowStep>, clock: { now: number }, moment: Moment, { by, held }: { by?: () => Promise<void>; held?: () => void }) {
  const update = steps.update.bind(steps);
  const seen = { kept: by ?? null, over: false, came: false };
  const comes = async (): Promise<void> => {
    if (!seen.over || seen.came) return;
    seen.came = true;
    await seen.kept?.();
  };
  steps.update = async (where, patch) => {
    const { output, status } = patch as { output?: Json | null; status?: string };
    // A command's answer names no request.
    if (!seen.kept && status === undefined && ((output?.request && output.result) ?? output?.check) !== undefined) {
      const written = Promise.withResolvers<UpdateResult>();
      seen.kept = async () => {
        clock.now += 1;
        written.resolve(await update(where, { ...patch, updatedAt: new Date(clock.now) }));
      };
      held?.();
      return written.promise;
    }
    if (moment === "before what it came to is written" && ["succeeded", "failed", "needs-attention", "queued"].includes(status ?? "")) await comes();
    const moved = await update(where, patch);
    if (moment === "while the step looks" && status === "running") await comes();
    return moved;
  };
  return seen;
}
const reads = (type: string, config: Json, over: Json = {}): Json => ({ id: "read", type, config: { connection: "tracker", ...config }, timeoutMs: 5 * SECOND, ...over });
const after = (value: string): Json => ({ id: "after", type: "host.exec", config: { hostId: HOST, command: "after", args: [`{{ nodes.read.output.${value} }}`] } });
const inRun = (node: Json, value: string, when = "success"): Json => flow([node, after(value)], [["start", "read"], ["read", "after", when]]);
const inCleanup = (node: Json, value: string): Json =>
  flow([{ id: "suite", type: "host.exec", config: { hostId: HOST, command: "suite" } }, { id: "clean", type: "cleanup.start", config: { timeoutSec: 1_800 } }, node, after(value)], [["start", "suite"], ["clean", "read"], ["read", "after"]]);

/** A run whose tracker has answered, and whose step has not got that before its time is over. */
async function lateTracker(e: EngineRun, raw: Json, moment: Moment): Promise<WorkflowStep> {
  const late = lastMoment(e.engine["deps"].repos.steps, e.clock, moment, { held: () => { e.held = true; } });
  const { id } = await e.start(raw);
  const { deadlineAt, status } = (await e.steps(id)).get("read")!;
  expect(status).toBe("waiting");
  e.clock.now = deadlineAt!.getTime() + 1;
  [late.over, e.held] = [true, false];
  await e.settle();
  expect(late.came).toBe(true);
  return (await e.steps(id)).get("read")!;
}

describe("a tracker's answer that comes as its step is given up", () => {
  const github = async () => {
    const tracker = new FakeGithub(() => 0);
    tracker.add(5, Date.parse("2026-12-01T00:00:00Z"));
    const e = await engineRun({
      http: async ({ method, url, body }) => {
        const sent = { method, path: url.pathname, query: url.searchParams, body: body ? (JSON.parse(String(body)) as Json) : {} };
        tracker.sent.push(sent);
        const { status, json } = sent.path.endsWith("/labels") ? { status: 200, json: [] } : tracker.answer(sent);
        return { status, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(json)), truncated: false, address: "203.0.113.1" };
      },
    });
    return { e, tracker };
  };
  const find = { project: "acme/app" };
  const issue = { issue: "acme/app#5" };
  const again = { retry: { attempts: 2, delayMs: 5 * SECOND } };
  const cases: Array<[string, Json]> = [
    ["issue.find", inRun(reads("issue.find", find), "key", "found")],
    ["issue.get", inRun(reads("issue.get", issue), "key")],
    ["an issue.get that would ask again", inRun(reads("issue.get", issue, again), "key")],
    ["issue.update, which would wait for a person", inRun(reads("issue.update", { ...issue, addLabels: ["seen"] }), "key")],
    ["an issue.update of a clean-up, which would fail", inCleanup(reads("issue.update", { ...issue, addLabels: ["seen"] }), "key")],
  ];

  it.each(cases.flatMap(([name, raw]) => MOMENTS.map((moment) => [name, moment, raw] as const)))("[TC-PDAUTO-620] is what the step ends with: %s, %s", async (_name, moment, raw) => {
    const { e, tracker } = await github();
    // What a clean-up comes after.
    e.answers.set("suite", { exitCode: 1 });
    const step = await lateTracker(e, raw, moment);
    expect(step).toMatchObject({ status: "succeeded", code: null, message: null, attempt: 0, output: { key: "acme/app#5" } });
    expect(step.output).not.toHaveProperty("result");
    // What comes after it goes on from that, and the tracker was asked once.
    expect(e.out.filter(({ what }) => what.command === "after").map(({ what }) => what.args)).toEqual([["acme/app#5"]]);
    const asked = tracker.sent.map(({ method, path }) => `${method} ${path}`);
    expect(asked).toEqual([...new Set(asked)]);
  });

  it.each([...MOMENTS])("[TC-PDAUTO-620] a save that was done in time is no save that ran out of time, %s", async (moment) => {
    const e = await attached();
    const step = await lateTracker(e, saving({ folder: "work/one", attachments: true }), moment);
    expect(step).toMatchObject({ status: "succeeded", code: null, output: { key: "OPS-1", saved: { folder: "work/one" } } });
    expect(e.host.files()).toEqual(["work/one/attachments/1-log.txt", "work/one/attachments/2-shot.txt", "work/one/issue.md"]);
  });
});

/** A step that waits, and what comes to it as its time is over; the step as it ends. */
async function lateAnswer(raw: Json, node: string, moment: Moment, answer: (h: EngineHarness, step: WorkflowStep) => Promise<void>, ready?: (h: EngineHarness) => Promise<void>): Promise<{ h: EngineHarness; step: WorkflowStep }> {
  const h = await engineHarness({ moving: true });
  open.push(h);
  const { runId } = await h.start(raw);
  await ready?.(h);
  const waits = (await h.steps(runId)).get(node)!;
  expect(waits.status).toBe("waiting");
  const late = lastMoment(h.engine["deps"].repos.steps, h.clock, moment, { by: () => answer(h, waits) });
  late.over = true;
  h.clock.now = waits.deadlineAt!.getTime() + 60 * SECOND;
  await h.engine.sweep();
  await h.drain();
  expect(late.came).toBe(true);
  return { h, step: (await h.steps(runId)).get(node)! };
}

describe("an answer about a session that comes as its check is given up", () => {
  const rules = [{ id: "any", kind: "ran", tool: "Skill", afterLastChange: true }];
  const checked = (over: Json): Json => engineFlow(
    [
      { id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } },
      { id: "ask", type: "agent.prompt", config: { text: "Review it" } },
      { id: "check", type: "session.check", config: { since: "ask", rules }, ...over },
      { id: "done", type: "notify", config: { title: "Reviewed" } },
    ],
    [["start", "pick"], ["pick", "ask"], ["ask", "check"], ["check", "done", "pass"]],
  );

  it.each([{}, { retry: { attempts: 2, delayMs: 5 * SECOND } }].flatMap((over) => MOMENTS.map((moment) => [Object.keys(over)[0] ?? "no retry", moment, over] as const)))("[TC-PDAUTO-620] is what the check ends with: %s, %s", async (_name, moment, over) => {
    const { h, step } = await lateAnswer(checked(over), "check", moment, async (on, { id, dispatchId }) => {
      await on.engine["finishCheck"](id, dispatchId!, { commandId: dispatchId!, sent: true, code: "ok", message: "", verdicts: [{ id: "any", passed: true, reason: "ran", count: 1 }] });
    }, (on) => on.finish(0, "done"));
    expect(step).toMatchObject({ status: "succeeded", branch: "pass", code: null, attempt: 0 });
    expect(h.checks).toHaveLength(1);
  });
});

describe("a person's answer that comes as the time of an approval is over", () => {
  const by = { id: OWNER.id, name: OWNER.name, person: true };
  const asks = (config: Json, over: Json = {}, other = false): Json => engineFlow(
    [{ id: "ask", type: "approval", config: { title: "Go?", options: [{ id: "go", label: "Go" }], ...config }, ...over }, ...["done", ...(other ? ["late"] : [])].map((id) => ({ id, type: "condition", config: { left: "a", op: "exists" } }))],
    [["start", "ask"], ["ask", "done", "go"], ...(other ? [["ask", "late", "timeout"] as [string, string, string]] : [])],
  );
  const cases: Array<[string, Json]> = [
    ["one without a time limit, which would fail", asks({}, { timeoutMs: 60 * SECOND })],
    ["one with a time limit, which would fail", asks({ timeLimitMinutes: 1 })],
    ["one with a time limit, which would go another way", asks({ timeLimitMinutes: 1 }, {}, true)],
  ];

  it.each(cases.flatMap(([name, raw]) => MOMENTS.map((moment) => [name, moment, raw] as const)))("[TC-PDAUTO-620] counts, as the person was told: %s, %s", async (_name, moment, raw) => {
    const { h, step } = await lateAnswer(raw, "ask", moment, async (on, waits) => {
      // The server the person asks has read its clock just before the time was over.
      const now = on.clock.now;
      on.clock.now = waits.deadlineAt!.getTime() - SECOND;
      await on.engine.decide(waits, "go", by);
      on.clock.now = now + 1;
    });
    expect(step).toMatchObject({ status: "succeeded", branch: "go", code: null, output: { decision: "go", decidedBy: OWNER.name } });
    const steps = await h.steps(step.runId);
    expect([steps.get("done")?.status, steps.get("late")?.status ?? "skipped"]).toEqual(["succeeded", "skipped"]);
  });
});
