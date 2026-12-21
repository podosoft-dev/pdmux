import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { cleanEngineRuns, engineRun, flow, HOST, ORG, OWNER, type EngineRun, type Json } from "./engine-run.fixture";
import realJudgeResult from "./fixtures/judge-result.json";
import { fleet, hostId, MINUTE, reported } from "./pick-fleet.fixture";
import type { EngineDependencies } from "./workflow-engine";
import { WorkflowStep } from "./workflow.entity";

/**
 * A server that stops right after a step's row names what it is about to send: the row says so and nothing that came of it is ever
 * written down. The server after it waits for that answer, and may not wait for good.
 */

setDefaultTimeout(20_000);
afterEach(cleanEngineRuns);

const yes = { stdout: JSON.stringify({ ...realJudgeResult, structured_output: { choice: "yes", reason: "because" } }) };
const choices = [{ id: "yes", description: "Yes" }, { id: "no", description: "No" }];
const judge = (config: Json = {}): Json => ({ id: "sent", type: "agent.judge", config: { hostId: HOST, prompt: "Is it ready?", choices, timeoutSec: 60, ...config } });

interface Stop {
  /** Whether it has stopped. */
  readonly there: boolean;
  /** The row of the step that was sending, as the server left it. */
  left(): Promise<WorkflowStep>;
  /** The next server starts, and `minutes` go by with its sweep every minute. */
  after(minutes: number): Promise<void>;
}

/**
 * Has the server stop as it names the `nth` thing it sends. `before` leaves the row as a server from before the deadline was written
 * together with that name did.
 */
function stopping(f: EngineRun, { nth = 1, before = false } = {}): Stop {
  const steps = f.db.getRepository(WorkflowStep);
  const update = steps.update.bind(steps);
  let [named, stopped, sending] = [0, false, ""];
  steps.update = async (where, values) => {
    // Nothing is written any more. What writes an answer tries until it is written, so that write never comes back.
    if (stopped) return values.status === "waiting" ? { affected: 0, raw: [], generatedMaps: [] } : new Promise<never>(() => undefined);
    const result = await update(where, values);
    if (result.affected && typeof values.dispatchId === "string" && ++named === nth) {
      [stopped, sending] = [true, values.dispatchId];
      if (before) await update({ dispatchId: sending }, { deadlineAt: null, updatedAt: values.updatedAt });
    }
    return result;
  };
  const left = (): Promise<WorkflowStep> => steps.findOneByOrFail({ dispatchId: sending });
  return {
    get there() { return stopped; },
    left,
    async after(minutes) {
      // What the old server was still told comes to nothing.
      await Bun.sleep(10);
      stopped = false;
      f.held = true;
      f.restart();
      for (let minute = 0; minute < minutes; minute++) {
        f.clock.now += MINUTE;
        await f.sweep();
        await f.settle();
        await Bun.sleep(2);
        await f.settle();
      }
    },
  };
}

type End = [run: string, step: string | undefined, code: string | null | undefined];
async function ends(f: EngineRun, runId: string, nodeId = "sent"): Promise<End> {
  const step = (await f.steps(runId)).get(nodeId);
  return [(await f.run(runId)).status, step?.status, step?.code];
}

const silent = { checks: { run: () => new Promise(() => undefined) } } as unknown as Partial<EngineDependencies>;
const pick: Json = { id: "pick", type: "session.pick", config: { want: "shell" } };
const one = (node: Json, ...first: Json[]): Json => {
  const nodes = [...first, { id: "sent", ...node }];
  return flow(nodes, nodes.map((to, index): [string, string] => [index === 0 ? "start" : String(nodes[index - 1]!.id), String(to.id)]));
};

describe.each([["its row says until when", false], ["its row was left without a deadline by an older server", true]])("[TC-PDAUTO-637] a server stopped before it heard, and %s", (_name, before) => {
  it.each<[string, Json, number, End]>([
    ["a command", one({ type: "host.exec", config: { hostId: HOST, command: "work", args: [], execTimeoutMs: 60_000 } }), 2 * MINUTE, ["needs-attention", "needs-attention", "EXEC_UNCONFIRMED"]],
    ["a judge", one(judge()), 2 * MINUTE, ["needs-attention", "needs-attention", "EXEC_UNCONFIRMED"]],
    ["a check", one({ type: "session.check", config: { rules: [{ id: "mine", kind: "git", test: "clean" }], timeoutSec: 30 } }, pick), MINUTE, ["failed", "failed", "CHECK_UNANSWERED"]],
    ["a request", one({ type: "http.request", timeoutMs: 30_000, config: { connection: "api", method: "POST", path: "/x" } }), MINUTE, ["needs-attention", "needs-attention", "HTTP_UNCONFIRMED"]],
    ["a question to a tracker", one({ type: "issue.find", timeoutMs: 6_000, config: { connection: "tracker", project: "acme/app" } }), 2 * MINUTE, ["failed", "failed", "ISSUE_READ_TIMEOUT"]],
  ])("[TC-PDAUTO-637] %s ends as one whose answer was lost", async (_kind, raw, limitMs, end) => {
    const f = await engineRun(silent);
    const stop = stopping(f, { before });
    const { id } = await f.start(raw);
    expect(stop.there).toBe(true);
    const left = await stop.left();
    expect([left.status, left.deadlineAt?.getTime()]).toEqual(["running", before ? undefined : f.clock.now + limitMs]);
    await stop.after(1);
    expect((await ends(f, id))[0]).toBe("running");
    await stop.after(14);
    expect(await ends(f, id)).toEqual(end);
  });

  it("[TC-PDAUTO-637] a command that may be sent again is sent again", async () => {
    const f = await engineRun();
    const stop = stopping(f, { before });
    const { id } = await f.start(one({ type: "host.exec", config: { hostId: HOST, command: "work", args: [], execTimeoutMs: 60_000, readOnly: true, retryLost: true } }));
    const sent = (): number => f.out.filter((each) => each.what.command === "work").length;
    const first = sent();
    await stop.after(15);
    expect([await ends(f, id), sent() - first]).toEqual([["succeeded", "succeeded", null], 1]);
  });

  it("[TC-PDAUTO-637] a judge that asks several times, at its second question", async () => {
    const f = await engineRun();
    f.answers.set("claude", yes);
    const stop = stopping(f, { nth: 2, before });
    const { id } = await f.start(one(judge({ votes: 3, undecided: "no" })));
    const left = await stop.left();
    expect([(left.output?.votes as Json[]).length, left.deadlineAt?.getTime()]).toEqual([1, before ? undefined : f.clock.now + 2 * MINUTE]);
    await stop.after(15);
    expect(await ends(f, id)).toEqual(["needs-attention", "needs-attention", "EXEC_UNCONFIRMED"]);
  });

  it("[TC-PDAUTO-637] a judge that chooses a host, and the run goes on to its pick", async () => {
    const [H1, H2] = [hostId(1), hostId(2)];
    const at = await fleet({ [H1]: ["w1"], [H2]: ["w1"] });
    for (const [id, weekly] of [[H1, 50], [H2, 55]] as const) at.views[id] = { agentVersion: "0.1.60", usage: [reported(at.f.clock.now + MINUTE, { weekly })] };
    const most = { want: "shell", order: "mostRemaining", program: "claude", prefer: "{{ nodes.sent.output.hostId }}" };
    const { id } = await at.f.service.create(ORG, OWNER, flow(
      [{ id: "look", type: "session.look", config: { pick: "pick" } }, { id: "sent", type: "agent.judge", config: { hostId: H1, prompt: "Which?", choicesFrom: "look", timeoutSec: 60 } }, { id: "pick", type: "session.pick", config: most }],
      [["start", "look"], ["look", "pick", "clear"], ["look", "pick", "none"], ["look", "sent", "unclear"], ["sent", "pick"], ["sent", "pick", "failure"]],
    ));
    const stop = stopping(at.f, { before });
    const runId = await at.start(id);
    expect(stop.there).toBe(true);
    await stop.after(15);
    expect(await ends(at.f, runId)).toEqual(["succeeded", "failed", "EXEC_UNCONFIRMED"]);
    expect((await at.pick(runId)).output?.hostId).toBe(H2);
  });
});
