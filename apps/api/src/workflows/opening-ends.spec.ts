import { afterEach, describe, expect, it } from "bun:test";

import { flow, ORG, OWNER } from "./engine-run.fixture";
import { MINUTE, stopOpenFleets, type FakeHost } from "./open-session.fixture";
import { aiFleet, type AiFleet } from "./pick-ai.fixture";

/** What a run that ends while a session is being opened for it gives back, by each way it can end. */
const A = "00000000-0000-4000-8000-0000000000a1";
const PERSON = { id: "someone", name: "Someone" };

afterEach(stopOpenFleets);

const cancel = async (at: AiFleet, runId: string): Promise<void> => {
  await at.f.engine.cancel(await at.run(runId), PERSON);
  await at.settle();
};
/** Nobody else took the AI's place or the host, and only the row by which the session is ended is left. */
const rows = async (at: AiFleet): Promise<number[]> => [(await at.slots("ai:")).length, (await at.slots("opening:")).length, (await at.slots("opened:")).length];
async function overAndOver(at: AiFleet, host: FakeHost): Promise<void> {
  for (let minute = 0; minute < 3; minute++) await at.beat(host, MINUTE).then(() => at.sweep());
}
async function opening(pick: Record<string, unknown> = {}): Promise<{ at: AiFleet; host: FakeHost; workflow: string }> {
  const at = await aiFleet();
  const host = await at.host(A, 0);
  await at.ai("one", { program: "claude", maxConcurrent: 1 });
  return { at, host, workflow: await at.flow("one", { open: true, maxPerHost: 2, ...pick }) };
}

describe("[TC-PDAUTO-833] a run that ends while its session is being opened", () => {
  // `ok`: the host had opened it. `never`: it opens it, and the answer never comes. `unsent`: it never opens it.
  for (const opens of ["ok", "never", "unsent"] as const) {
    it(`[TC-PDAUTO-833] gives its places back as it is cancelled (${opens}), and the session is ended, five times over`, async () => {
      const { at, host, workflow } = await opening();
      host.opens = opens;
      for (let n = 1; n <= 5; n++) {
        host.stuck = true;
        const [a, b] = [await at.start(workflow), await at.start(workflow)];
        expect([(await at.pick(a)).output?.opening !== undefined, (await at.pick(b)).output?.aiPassed]).toEqual([true, [{ name: "one", why: "busy" }]]);
        expect(await rows(at)).toEqual([1, 1, 1]);
        await cancel(at, a);
        expect(await rows(at)).toEqual([0, 0, 1]);
        await cancel(at, b);
        expect((await at.ais.list(ORG))[0]?.inUse).toBe(0);
        host.stuck = false;
        await overAndOver(at, host);
        expect([host.live.filter(({ goneAt }) => goneAt === undefined).length, at.ended.length, await rows(at)]).toEqual([0, opens === "unsent" ? 0 : n, [0, 0, 0]]);
      }
    });
  }

  it("[TC-PDAUTO-833] gives them back when another step of it fails", async () => {
    const { at, host } = await opening();
    at.f.answers.set("bad", { exitCode: 1 });
    const workflow = (await at.f.service.create(ORG, OWNER, flow([
      { id: "pick", type: "session.pick", config: { want: "shell", ai: "one", open: true, maxPerHost: 2 } },
      { id: "bad", type: "host.exec", config: { hostId: A, command: "bad" } },
    ], [["start", "pick"], ["start", "bad"]]))).id;
    for (let n = 1; n <= 5; n++) {
      host.stuck = true;
      const run = await at.start(workflow);
      expect([(await at.run(run)).status, (await at.pick(run)).output?.opening !== undefined, await rows(at)]).toEqual(["failed", true, [0, 0, 1]]);
      host.stuck = false;
      await overAndOver(at, host);
      expect([at.ended.length, await rows(at)]).toEqual([n, [0, 0, 0]]);
    }
  });

  it("[TC-PDAUTO-833] keeps them while it goes on: switching the workflow off cuts no run off", async () => {
    const { at, host, workflow } = await opening();
    host.stuck = true;
    const run = await at.start(workflow);
    await at.f.service.setEnabled(ORG, workflow, OWNER, false);
    await at.settle();
    expect([(await at.run(run)).status, await rows(at)]).toEqual(["running", [1, 1, 1]]);
    await at.beat(host);
    expect([(await at.pick(run)).status, await rows(at)]).toEqual(["succeeded", [1, 0, 1]]);
    await cancel(at, run);
    // Its CLI was being started in it: the session is the workflow's until that is over (`closeLeftAfterHours`).
    expect(await rows(at)).toEqual([0, 0, 1]);
  });
});

describe("[TC-PDAUTO-833] a run that is deleted with its workflow while a host still opens a session for it", () => {
  async function deleted(prepare: (host: FakeHost) => void = () => undefined) {
    const { at, host, workflow } = await opening();
    host.stuck = true;
    host.opens = "never";
    const run = await at.start(workflow);
    await cancel(at, run);
    await at.f.service.remove(ORG, workflow, OWNER);
    host.stuck = false;
    prepare(host);
    await overAndOver(at, host);
    return { at, host };
  }

  it("[TC-PDAUTO-833] has that session ended all the same", async () => {
    const { at, host } = await deleted();
    expect([at.ended.length, host.live.length, await rows(at)]).toEqual([1, 0, [0, 0, 0]]);
  });

  it("[TC-PDAUTO-833] but not one that somebody used, which is no longer remembered", async () => {
    for (const prepare of [(host: FakeHost) => void (host.live[0]!.typedAt = 9_000), (host: FakeHost) => void (host.live[0]!.state = "working")]) {
      const { at, host } = await deleted(prepare);
      expect([at.ended.length, host.live.length, await rows(at)]).toEqual([0, 1, [0, 0, 0]]);
    }
  });
});
