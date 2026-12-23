import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { cleanEngineRuns, OWNER, type Json } from "./engine-run.fixture";
import { alive, openFleet, stopOpenFleets, type FakeHost, type OpenFleet } from "./open-session.fixture";
import { WorkflowStep } from "./workflow.entity";

/** The end of the sessions runs opened, across restarts of the server and beside what people do meanwhile. */

setDefaultTimeout(20_000);
afterEach(async () => {
  stopOpenFleets();
  await cleanEngineRuns();
});

const A = "11111111-1111-4111-8111-000000000001";
const BY = { id: "owner", name: "Owner" };
const JOB = "pdmux.flow.sessions";
const ASK: Json = { id: "ask", type: "approval", config: { title: "Hold", options: [{ id: "ok", label: "OK" }, { id: "no", label: "No" }, { id: "back", label: "Back" }, { id: "hand", label: "Hand" }] } };
const AFTER = {
  nodes: [ASK, { id: "bad", type: "host.exec", config: { command: "bad", session: "pick" } }, { id: "back", type: "lease.release", config: { session: "pick" } }, { id: "wait", type: "approval", config: { title: "Later", options: [{ id: "ok", label: "OK" }] } }, { id: "over", type: "handoff", config: { message: "Yours" } }],
  edges: [["pick", "ask"], ["ask", "bad", "no"], ["ask", "back", "back"], ["ask", "over", "hand"], ["back", "wait"]] as Array<[string, string, string?]>,
};

async function holding(): Promise<{ at: OpenFleet; host: FakeHost; run: string; key: string }> {
  const at = await openFleet();
  const host = at.add(A);
  await at.beat(host);
  at.f.answers.set("bad", { exitCode: 1 });
  const run = await at.start(await at.save({}, AFTER));
  expect(await at.pick(run)).toMatchObject({ status: "succeeded", output: { opened: true } });
  return { at, host, run, key: host.live[0]!.id };
}
const endsOf = async (at: OpenFleet, run: string) => [(await at.run(run)).status, (await at.pick(run)).output?.sessionEnd, alive(at.hosts[0]!).length, await at.remembered()];

describe("[TC-PDAUTO-782] a server that stops meanwhile", () => {
  it("[TC-PDAUTO-782] as it ends the session: the next one does not take its hold for somebody else's", async () => {
    const { at, host, run } = await holding();
    at.f.lost.job = JOB;
    await at.answer(run);
    host.stuck = true;
    // The process that stops here holds the session and never gives it back.
    void at.f.engine.settleSessions({ runId: run });
    for (let n = 0; n < 200 && (await at.view(host)).sessions[0]?.automation?.lease == null; n++) await Bun.sleep(2);
    expect((await at.view(host)).sessions[0]?.automation?.lease).not.toBeNull();
    host.stuck = false;
    at.f.lost.job = null;
    at.f.restart();
    await at.f.engine.settleSessions({ runId: run });
    expect(await endsOf(at, run)).toEqual(["succeeded", undefined, 1, 1]);
    for (let n = 0; n < 2; n++) await at.sweep();
    expect(await endsOf(at, run)).toEqual(["succeeded", "ended", 0, 0]);
    expect(at.ended.length).toBe(1);
  });

  it("[TC-PDAUTO-782] just after the run ended, before it gave its session back", async () => {
    const { at, run } = await holding();
    at.f.lost.job = JOB;
    const release = at.dispatches.releaseLease;
    at.dispatches.releaseLease = async () => ({ released: false });
    await at.answer(run);
    at.dispatches.releaseLease = release;
    at.f.lost.job = null;
    at.f.restart();
    await at.sweep();
    expect(await endsOf(at, run)).toEqual(["succeeded", undefined, 1, 1]);
    // The run's hold runs out by itself.
    for (let n = 0; n < 32; n++) await at.sweep();
    expect(await endsOf(at, run)).toEqual(["succeeded", "ended", 0, 0]);
  });

  it("[TC-PDAUTO-782] what somebody else holds is left to them", async () => {
    const { at, host, run, key } = await holding();
    at.f.lost.job = JOB;
    await at.answer(run);
    at.f.lost.job = null;
    await at.dispatches.lease("personal:owner", A, { backend: "native", sessionKey: key }, { id: "key-1", name: "Key", via: "mcp" });
    await at.sweep();
    expect([await endsOf(at, run), at.ended, alive(host).length]).toEqual([["succeeded", "kept: held", 1, 0], [], 1]);
  });
});

describe("[TC-PDAUTO-783] work a person sent through pdmux after the run", () => {
  it.each(["web", "mcp"] as const)("[TC-PDAUTO-783] by %s keeps the session", async (via) => {
    const { at, run, key } = await holding();
    at.f.lost.job = JOB;
    await at.answer(run);
    at.f.lost.job = null;
    await at.send(at.hosts[0]!, key, via);
    await at.sweep();
    expect([await endsOf(at, run), at.ended]).toEqual([["succeeded", "kept: typed", 1, 0], []]);
  });

  it("[TC-PDAUTO-783] so it does after the run gave the session back and went on", async () => {
    const { at, run, key } = await holding();
    await at.answer(run, "back");
    await at.send(at.hosts[0]!, key, "web");
    await at.f.engine.decide((await at.f.steps(run)).get("wait")!, "ok", BY);
    await at.settle();
    expect(await endsOf(at, run)).toEqual(["succeeded", "kept: typed", 1, 0]);
  });

  it.each([["another workflow", "kept: held", "kept: held"], ["the same workflow", undefined, "ended"], ["nobody knows which", "kept: held", "kept: held"]])("[TC-PDAUTO-783] [TC-PDAUTO-796] what a run of %s sent there: while it goes on %s, and then %s", async (whose, during, after) => {
    const { at, run, key } = await holding();
    at.f.lost.job = JOB;
    await at.answer(run);
    const { workflowId } = await at.run(run);
    const other = await at.start(whose === "the same workflow" ? workflowId : await at.save({}, AFTER));
    const dispatchId = await at.send(at.hosts[0]!, key, "flow");
    if (whose !== "nobody knows which") await at.f.db.getRepository(WorkflowStep).update({ runId: other, nodeId: "pick" }, { dispatchId });
    at.f.lost.job = null;
    await at.sweep();
    expect([(await at.pick(run)).output?.sessionEnd, at.ended]).toEqual([during, []]);
    await at.f.engine.cancel(await at.run(other), BY);
    await at.settle();
    await at.sweep();
    expect((await at.pick(run)).output?.sessionEnd).toBe(after);
  });

  it("[TC-PDAUTO-783] what the run itself sent does not", async () => {
    const at = await openFleet();
    const host = at.add(A);
    await at.beat(host);
    await at.known(host);
    const run = await at.start(await at.save({}, { nodes: [{ id: "go", type: "agent.start", config: { session: "pick", program: "claude", cwd: "/work" } }], edges: [["pick", "go"]] }));
    const step = (await at.f.steps(run)).get("go")!;
    expect(step.dispatchId).toBeString();
    await at.dispatches.run({ id: step.dispatchId });
    Object.assign(host.live[0]!, { state: "idle", profile: "claude" });
    await at.beat(host);
    await at.dispatches.settle(A, { commandId: step.dispatchId!, code: "ok", message: "", lines: [] });
    await at.f.engine.noteDispatch(await at.dispatches.get("personal:owner", step.dispatchId!));
    await at.settle();
    await at.sweep();
    expect([await endsOf(at, run), at.ended.length]).toEqual([["succeeded", "ended", 0, 0], 1]);
  });
});

describe("[TC-PDAUTO-785] a run whose session was closed", () => {
  const over = async (state: string): Promise<{ at: OpenFleet; host: FakeHost; run: string }> => {
    const made = await holding();
    if (state !== "shell") Object.assign(made.host.live[0]!, { state, profile: "claude" });
    await made.at.beat(made.host);
    await made.at.answer(made.run, "no");
    return made;
  };
  const again = async (at: OpenFleet, id: string, how: "retryStep" | "skipStep"): Promise<unknown> => {
    const run = await at.run(id);
    return at.f.engine[how](run, (await at.f.steps(id)).get("bad")!, run.revision, BY).then(() => "went on", (error: { code?: string; details?: unknown }) => [error.code, error.details]);
  };

  it.each(["retryStep", "skipStep"] as const)("[TC-PDAUTO-785] refuses %s and says why, with nothing changed", async (how) => {
    const { at, host, run } = await over("shell");
    expect(await endsOf(at, run)).toEqual(["failed", "ended", 0, 0]);
    // Its hold has run out, and the host has stopped it.
    await at.sweep();
    await at.beat(host);
    const { revision } = await at.run(run);
    expect(await again(at, run, how)).toEqual(["SESSION_CLOSED", { revision, nodeId: "pick" }]);
    expect([(await at.run(run)).status, (await at.f.steps(run)).get("bad")?.status, (await at.dispatches.leasesOfRun("personal:owner", run)).length]).toEqual(["failed", "failed", 0]);
  });

  it("[TC-PDAUTO-785] also when a person ended it, before anything noted that", async () => {
    const { at, host, run } = await over("idle");
    host.live = [];
    await at.beat(host);
    expect(await again(at, run, "retryStep")).toMatchObject(["SESSION_CLOSED", { nodeId: "pick" }]);
  });

  it("[TC-PDAUTO-785] also while its host is away", async () => {
    const { at, host, run } = await over("shell");
    host.online = false;
    expect(await again(at, run, "retryStep")).toMatchObject(["SESSION_CLOSED", { nodeId: "pick" }]);
  });

  it("[TC-PDAUTO-785] also for a step that starts an AI CLI, which would only say that the session is not ready", async () => {
    const at = await openFleet();
    const host = at.add(A);
    await at.known(host);
    await at.beat(host);
    const run = await at.start(await at.save({}, { nodes: [{ id: "bad", type: "agent.start", config: { session: "pick", program: "claude" } }], edges: [["pick", "bad"]] }));
    const { dispatchId } = (await at.f.steps(run)).get("bad")!;
    await at.dispatches.run({ id: dispatchId });
    await at.dispatches.settle(A, { commandId: dispatchId!, code: "TARGET_NOT_READY", message: "", lines: [] });
    await at.f.engine.noteDispatch(await at.dispatches.get("personal:owner", dispatchId!));
    await at.settle();
    await at.beat(host);
    expect([(await at.run(run)).status, host.live.length]).toEqual(["failed", 0]);
    expect(await again(at, run, "retryStep")).toMatchObject(["SESSION_CLOSED", { nodeId: "pick" }]);
  });

  it("[TC-PDAUTO-785] one that is still there is taken again", async () => {
    const { at, run } = await over("idle");
    at.f.answers.set("bad", { exitCode: 0 });
    expect(await again(at, run, "retryStep")).toBe("went on");
    await at.settle();
    expect((await at.run(run)).status).toBe("succeeded");
  });

  it("[TC-PDAUTO-785] a run may still go on from the pick, and gets another", async () => {
    const { at, host, run } = await over("shell");
    at.f.answers.set("bad", { exitCode: 0 });
    await at.sweep();
    await at.beat(host);
    const ended = await at.run(run);
    const next = await at.f.service.continueRun(ended.organizationId, run, OWNER, { nodeId: "pick", confirm: true });
    await at.settle();
    await at.beat(host);
    expect(await at.pick(next.id)).toMatchObject({ status: "succeeded", output: { opened: true } });
  });
});

describe("[TC-PDAUTO-783] a run that goes on in the session of a failed one", () => {
  /** The failed run left an AI CLI, and another run goes on from its question. */
  async function continued(): Promise<{ at: OpenFleet; host: FakeHost; run: string; next: string; key: string; decide: (node: string, option: string) => Promise<void> }> {
    const { at, host, run, key } = await holding();
    Object.assign(host.live[0]!, { state: "idle", profile: "claude" });
    await at.beat(host);
    await at.answer(run, "no");
    const { id: next } = await at.f.service.continueRun((await at.run(run)).organizationId, run, OWNER, { nodeId: "ask", confirm: true });
    await at.settle();
    const decide = async (node: string, option: string): Promise<void> => {
      await at.f.engine.decide((await at.f.steps(next)).get(node)!, option, BY);
      await at.settle();
    };
    return { at, host, run, next, key, decide };
  }
  const empties = async (at: OpenFleet, host: FakeHost): Promise<void> => {
    Object.assign(host.live[0]!, { state: "shell", profile: undefined });
    await at.beat(host);
    await at.sweep();
  };

  it("[TC-PDAUTO-783] and hands it to a person: it is theirs, an empty shell too", async () => {
    const { at, host, run, next, decide } = await continued();
    await decide("ask", "hand");
    expect((await at.run(next)).status).toBe("handed-over");
    await empties(at, host);
    expect([await endsOf(at, run), at.ended]).toEqual([["failed", "kept: handed-over", 1, 0], []]);
  });

  it("[TC-PDAUTO-783] keeps it until it is over, also once it gave it back", async () => {
    const { at, host, run, decide } = await continued();
    await decide("ask", "back");
    await empties(at, host);
    expect([at.ended, await at.remembered()]).toEqual([[], 1]);
    await decide("wait", "ok");
    await at.sweep();
    expect(await endsOf(at, run)).toEqual(["failed", "ended", 0, 0]);
  });

  it("[TC-PDAUTO-783] and what it sent there, whichever try of a step that was, is no other workflow's", async () => {
    const { at, host, run, key, decide } = await continued();
    await decide("ask", "no");
    await at.send(host, key, "flow");
    await at.sweep();
    expect(await endsOf(at, run)).toEqual(["failed", "kept: in-use", 1, 1]);
  });
});
