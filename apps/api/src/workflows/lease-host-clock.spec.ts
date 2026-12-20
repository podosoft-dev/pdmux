import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { cleanEngineRuns, flow, ORG } from "./engine-run.fixture";
import { heldSession, stopHeldSessions, twoPrompts, type HeldSession } from "./held-session.fixture";

/**
 * A person's typing is reported by the host's clock, and a lease is taken by the server's. Three minutes behind, a key
 * pressed after the lease was taken read as from before it, and the run typed over the person; three minutes ahead, one
 * from before it stopped the run.
 */
setDefaultTimeout(20_000);
afterEach(async () => {
  stopHeldSessions();
  await cleanEngineRuns();
});

const CLOCKS: [string, number][] = [["right", 0], ["3 minutes behind", 180_000], ["3 minutes ahead", -180_000]];
const KEYS = { source: "keys" } as never;
const PROMPT = { source: "prompt" } as never;

/** A person's keys now, while the run's turn is under way. */
async function personTypes(h: HeldSession): Promise<void> {
  h.clock.now += 5_000;
  await h.beat({ state: "busy", since: h.seconds(), humanInputAt: h.seconds(), humanInputBy: KEYS });
}

describe("[TC-PDAUTO-555] automation does not type over a person, whatever the host's clock says", () => {
  it.each(CLOCKS)("[TC-PDAUTO-555] a host whose clock is %s: typed after the run took the session, its next prompt stays back", async (_name, hostBehindMs) => {
    const h = await heldSession({}, { hostBehindMs });
    const { id } = await h.start(twoPrompts());
    await personTypes(h);
    expect(h.stops).toHaveLength(1);
    await h.turnEnds();
    expect(await h.run(id)).toMatchObject({ status: "failed", code: "LEASE_INTERVENED" });
    expect(h.prompts()).toEqual(["Fix the test"]);
  });

  it.each(CLOCKS)("[TC-PDAUTO-555] a host whose clock is %s: typed a minute before it, the run goes on", async (_name, hostBehindMs) => {
    const h = await heldSession({}, { hostBehindMs });
    const typed = h.seconds() - 60;
    await h.beat({ humanInputAt: typed, humanInputBy: KEYS });
    const { id } = await h.start(twoPrompts());
    await h.turnEnds();
    expect(h.stops).toEqual([]);
    expect(h.prompts()).toEqual(["Fix the test", "Now commit it"]);
    expect((await h.run(id)).status).toBe("succeeded");
  });

  it.each(CLOCKS)("[TC-PDAUTO-555] a host whose clock is %s: a run that answers the typing goes on, and the next typing stops it again", async (_name, hostBehindMs) => {
    const h = await heldSession({}, { hostBehindMs });
    const { id } = await h.start(twoPrompts(
      [{ id: "gap", type: "delay", config: { ms: 1_000 } }, { id: "more", type: "agent.wait" }, { id: "third", type: "agent.prompt", config: { text: "Push it" } }],
      [["turn", "second", "intervened"], ["second", "gap"], ["gap", "more"], ["more", "third"]],
    ));
    await personTypes(h);
    await h.turnEnds();
    // The same typing is reported on and on, and has been let pass.
    expect(h.prompts()).toEqual(["Fix the test", "Now commit it"]);
    expect((await h.dispatches.leasesOfRun(ORG, id)).map((lease) => lease.intervenedAt)).toEqual([null]);
    await personTypes(h);
    expect(h.stops).toHaveLength(2);
    await h.turnEnds();
    expect(await h.run(id)).toMatchObject({ status: "failed", code: "LEASE_INTERVENED" });
    expect(h.prompts()).toHaveLength(2);
  });

  it.each(CLOCKS)("[TC-PDAUTO-555] a host whose clock is %s: the run's own prompt, reported as a person's by an older agent, stops nothing", async (_name, hostBehindMs) => {
    const h = await heldSession({}, { hostBehindMs });
    await h.start(twoPrompts());
    const own = h.seconds();
    h.clock.now += 5_000;
    await h.beat({ state: "busy", since: own, humanInputAt: own, humanInputBy: PROMPT });
    expect(h.stops).toEqual([]);
    // One a person submitted later does.
    h.clock.now += 20_000;
    await h.beat({ humanInputAt: h.seconds(), humanInputBy: PROMPT });
    expect(h.stops).toHaveLength(1);
  });

  it.each(CLOCKS)("[TC-PDAUTO-555] a host whose clock is %s: going on from an ended run asks about what was typed since it took the session, and nothing older", async (_name, hostBehindMs) => {
    const read = async (h: HeldSession, id: string): Promise<string[]> => (await h.service.getRun(ORG, id, { id: "owner", name: "Owner", canManage: false, person: true })).typedSinceEnd.map((one) => one.typedAt);
    const after = await heldSession({}, { hostBehindMs });
    const { id } = await after.start(twoPrompts());
    await personTypes(after);
    const typed = after.seconds();
    await after.turnEnds();
    expect(await read(after, id)).toEqual([new Date(typed * 1000).toISOString()]);

    const before = await heldSession({}, { hostBehindMs });
    await before.beat({ humanInputAt: before.seconds() - 60, humanInputBy: KEYS });
    const ended = await before.start(twoPrompts());
    await before.turnEnds();
    expect((await before.run(ended.id)).status).toBe("succeeded");
    expect(await read(before, ended.id)).toEqual([]);

    // The run's own prompt, reported as a person's by an older agent, is nobody's typing.
    const own = await heldSession({}, { hostBehindMs });
    const prompted = await own.start(twoPrompts());
    own.clock.now += 5_000;
    await own.beat({ state: "busy", since: own.seconds() - 5, humanInputAt: own.seconds() - 5, humanInputBy: PROMPT });
    await own.turnEnds();
    expect((await own.run(prompted.id)).status).toBe("succeeded");
    expect(await read(own, prompted.id)).toEqual([]);
  });
});

describe("[TC-PDAUTO-556] a wait after a step that failed goes by the endings since, whatever the host's clock says", () => {
  it.each(CLOCKS)("[TC-PDAUTO-556] a host whose clock is %s: the failed turn the step told of is not told again, and the next one is", async (_name, hostBehindMs) => {
    for (const again of [false, true]) {
      const h = await heldSession({}, { hostBehindMs });
      const { id } = await h.start(flow(
        [{ id: "pick", type: "session.pick", config: { want: "idle", program: "claude" } }, { id: "task", type: "agent.task", config: { text: "Fix the test" } }, { id: "gap", type: "delay", config: { ms: 1_000 } }, { id: "turn", type: "agent.wait" }],
        [["start", "pick"], ["pick", "task"], ["task", "gap", "failure"], ["gap", "turn"]],
      ));
      await h.turnEnds({ ended: "failure" });
      expect((await h.steps(id)).get("task")).toMatchObject({ status: "failed", code: "AGENT_TURN_FAILED" });
      h.clock.now += 3_000;
      await h.beat(again ? { since: h.seconds() } : {});
      expect((await h.steps(id)).get("turn")).toMatchObject(again ? { status: "failed", code: "AGENT_TURN_FAILED" } : { status: "succeeded", branch: "idle" });
    }
  });
});
