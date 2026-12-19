import { afterEach, describe, expect, it } from "bun:test";

import { cleanEngineRuns, engineRun, flow, HOST, ORG, OWNER, type EngineRun, type Json } from "./engine-run.fixture";

/** What a run that continues another knows of it, and what is its own: the lease on the session it took again. */
afterEach(cleanEngineRuns);

const say = (id: string, args: string[], extra: Json = {}): Json => ({ id, type: "host.exec", config: { hostId: HOST, command: id, args, ...extra } });
const argsOf = (f: EngineRun, command: string): unknown[] => f.out.filter((one) => one.kind === "exec" && one.what.command === command).map((one) => one.what.args);

describe("the run a run continues", () => {
  /** Says which run it continues, in an argument, in a repeat group and in its clean-up, and asks whether there is one. */
  const work = flow([
    say("first", []),
    { id: "loop", type: "repeat", config: { max: 1 } },
    { ...say("inside", ["{{ run.continuedFromRunId }}"]), group: "loop" },
    say("work", ["--from={{ run.continuedFromRunId }}", "{{ run.id }}"]),
    { id: "any", type: "condition", config: { left: "{{ run.continuedFromRunId }}", op: "exists" } },
    say("again", []),
    say("fresh", []),
    say("last", []),
    { id: "clean", type: "cleanup.start", config: { when: "both" } },
    say("undo", ["{{ run.continuedFromRunId }}"]),
  ], [["start", "first"], ["first", "loop"], ["loop", "work", "done"], ["work", "any"], ["any", "again", "true"], ["any", "fresh", "false"], ["again", "last"], ["fresh", "last"], ["clean", "undo"]]);

  it("[TC-PDAUTO-495] is empty and does not exist in an ordinary run, and is the run right before in one that continues", async () => {
    const f = await engineRun();
    f.answers.set("last", { exitCode: 2 });
    const one = await f.start(work);
    expect(one.status).toBe("failed");
    const two = await f.service.continueRun(ORG, one.id, OWNER, { nodeId: "loop" });
    await f.settle();
    // A continued run that is continued: the one before it, not the first of them.
    const three = await f.service.continueRun(ORG, two.id, OWNER, { nodeId: "work" });
    await f.settle();
    expect(argsOf(f, "work")).toEqual([["--from=", one.id], [`--from=${one.id}`, two.id], [`--from=${two.id}`, three.id]]);
    expect(argsOf(f, "inside")).toEqual([[""], [one.id]]);
    expect(argsOf(f, "undo")).toEqual([[""], [one.id], [two.id]]);
    expect([argsOf(f, "fresh").length, argsOf(f, "again").length]).toEqual([1, 2]);
  });
});

describe("the session a continued run takes again", () => {
  const work = flow([
    { id: "pick", type: "session.pick", config: { want: "shell" } },
    say("bad", ["{{ nodes.pick.output.leaseId }}"]),
  ], [["start", "pick"], ["pick", "bad"]]);

  it("[TC-PDAUTO-496] is held under a lease of its own, which its templates read; the rest of the pick is as it was", async () => {
    const f = await engineRun();
    f.answers.set("bad", { exitCode: 2 });
    const old = await f.start(work);
    const before = (await f.steps(old.id)).get("pick")!.output!;
    const { id } = await f.service.continueRun(ORG, old.id, OWNER, { nodeId: "bad" });
    const after = (await f.steps(id)).get("pick")!.output!;
    await f.settle();
    expect(after.leaseId).toBeString();
    expect(after.leaseId).not.toBe(before.leaseId);
    expect({ ...after, leaseId: null }).toEqual({ ...before, leaseId: null });
    expect(argsOf(f, "bad")).toEqual([[before.leaseId], [after.leaseId]]);
    // The ended run's own record is not touched.
    expect((await f.steps(old.id)).get("pick")!.output).toEqual(before);
  });

  it("[TC-PDAUTO-496] has a new lease as well when a step of the failed run itself is tried again", async () => {
    const f = await engineRun();
    f.answers.set("bad", { exitCode: 2 });
    const run = await f.start(work);
    const steps = await f.steps(run.id);
    const before = steps.get("pick")!.output!;
    await f.service.retryStep(ORG, run.id, steps.get("bad")!.id, OWNER, run.revision);
    await f.settle();
    const after = (await f.steps(run.id)).get("pick")!.output!;
    expect(after.leaseId).not.toBe(before.leaseId);
    expect({ ...after, leaseId: null }).toEqual({ ...before, leaseId: null });
    expect(argsOf(f, "bad")).toEqual([[before.leaseId], [after.leaseId]]);
  });
});
