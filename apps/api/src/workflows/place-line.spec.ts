import { describe, expect, it } from "bun:test";

import { runFlow, runHarnesses, type RunHarness } from "./agent-run.fixture";
import { engineFlow, HOST, ORG, OWNER } from "./engine.fixture";
import { WorkflowRun } from "./workflow.entity";

/** A host has two places for commands and two for jobs. Who stands in line for one, and who gets it when it comes free. */
const made = runHarnesses();
const MINUTE = 60_000;
type Json = Record<string, unknown>;
const by = { id: OWNER.id, name: OWNER.name, person: true };
const pause = async (h: RunHarness, runId: string): Promise<void> => { const run = await h.run(runId); await h.engine.pause(run, run.revision, by); await h.hear(); };
const resume = async (h: RunHarness, runId: string): Promise<void> => { const run = await h.run(runId); await h.engine.resume(run, run.revision, by); await h.hear(); };

/** One kind of place: what takes one, what the host was given so far, and how the `index`th of that ends. */
interface Kind {
  config: Json;
  began(h: RunHarness): string[];
  ends(h: RunHarness, ...indexes: number[]): Promise<void>;
}
const COMMANDS: Kind = {
  config: {},
  began: (h) => h.execs.map(({ command }) => command),
  ends: async (h, ...indexes) => { await Promise.all(indexes.map((index) => h.answerExec(index))); },
};
const JOBS: Kind = {
  config: { detached: true, timeLimitMinutes: 240 },
  began: (h) => h.host.starts.map(({ command }) => command),
  ends: async (h, ...indexes) => { for (const index of indexes) h.host.end(h.host.starts[index]!.jobId, { stdout: "" }); await h.hear(); },
};
const kinds: Array<[string, Kind]> = [["a command", COMMANDS], ["a job", JOBS]];

const flow = ({ config }: Kind, ...ids: string[]): Json => engineFlow(ids.map((id) => ({ id, type: "host.exec", config: { hostId: HOST, command: id, ...config } })), ids.map((id) => ["start", id]));
/** `a` and `b` have the two places, and a run each for `ids` stands in line for the next, in that order. */
async function inLine(h: RunHarness, kind: Kind, ...ids: string[]): Promise<Record<string, string>> {
  await h.start(flow(kind, "a", "b"));
  const runs: Record<string, string> = {};
  for (const id of ids) runs[id] = (await h.start(flow(kind, id))).runId;
  await h.hear();
  expect([...kind.began(h)].sort()).toEqual(["a", "b"]);
  return runs;
}
/**
 * `then` happens as `asked` first answers that there is no room, before the one who asked hears it: its step is still `running` then, and
 * nobody who looks through the line finds it.
 */
function betweenTheNo<A extends unknown[], R>(ask: (...args: A) => Promise<R>, no: R, then: () => Promise<void>): (...args: A) => Promise<R> {
  let done = false;
  return async (...args) => {
    const answer = await ask(...args);
    if (!done && answer === no) {
      done = true;
      await then();
    }
    return answer;
  };
}
/** The `index`th job ends and the server hears it; what that woke has still to look. */
const heard = async (h: RunHarness, index: number): Promise<void> => {
  h.host.end(h.host.starts[index]!.jobId, { stdout: "" });
  for (const state of h.host.outbox.splice(0)) await h.engine.agentRuns.take(HOST, state);
};
const looksOf = async (h: RunHarness, runs: Record<string, string>): Promise<number[]> => Promise.all(Object.entries(runs).map(async ([id, runId]) => (await h.steps(runId)).get(id)!.wakes));

describe("a place on a host that comes free", () => {
  it.each(kinds)("[TC-PDAUTO-580] for %s goes past a step whose run is paused to the next in line, at once, and that step has its turn after the pause", async (_name, kind) => {
    const h = await made();
    const runs = await inLine(h, kind, "held", "next", "last");
    await pause(h, runs.held!);
    await kind.ends(h, 0);
    expect(kind.began(h).slice(2)).toEqual(["next"]);
    // It kept its place in the line: it goes before the one that came after it.
    await resume(h, runs.held!);
    expect(kind.began(h).slice(2)).toEqual(["next"]);
    await kind.ends(h, 1);
    expect(kind.began(h).slice(2)).toEqual(["next", "held"]);
    await kind.ends(h, 2);
    expect(kind.began(h).slice(2)).toEqual(["next", "held", "last"]);
  });

  it.each(kinds)("[TC-PDAUTO-580] for %s is offered once to each in line when none of them can go, and is there for the first that can", async (_name, kind) => {
    const h = await made();
    const runs = await inLine(h, kind, "one", "two", "three");
    for (const runId of Object.values(runs)) await pause(h, runId);
    const before = await looksOf(h, runs);
    await kind.ends(h, 0);
    expect(kind.began(h)).toHaveLength(2);
    expect(await looksOf(h, runs)).toEqual(before.map((looks) => looks + 1));
    // The sweep wakes them all by itself, and none of them wakes another then.
    await h.later(2 * MINUTE);
    expect(await looksOf(h, runs)).toEqual(before.map((looks) => looks + 2));
    await resume(h, runs.two!);
    expect(kind.began(h).slice(2)).toEqual(["two"]);
    await resume(h, runs.one!);
    expect(kind.began(h).slice(2)).toEqual(["two"]);
    await kind.ends(h, 1);
    expect(kind.began(h).slice(2)).toEqual(["two", "one"]);
  });

  it.each(kinds)("[TC-PDAUTO-580] for %s goes to one step, and two at once go to two", async (_name, kind) => {
    const h = await made();
    const runs = await inLine(h, kind, "held", "next", "then", "last");
    await pause(h, runs.held!);
    await kind.ends(h, 0, 1);
    expect(kind.began(h).slice(2)).toEqual(["next", "then"]);
    const before = await looksOf(h, { last: runs.last! });
    await resume(h, runs.held!);
    await kind.ends(h, 2);
    expect(kind.began(h).slice(4)).toEqual(["held"]);
    // Nobody behind the one that took it is asked.
    expect(await looksOf(h, { last: runs.last! })).toEqual(before);
  });

  it.each(kinds)("[TC-PDAUTO-584] for %s goes to the step that was just told there is none, without a look of the sweep", async (_name, kind) => {
    const h = await made();
    await h.start(flow(kind, "a", "b"));
    await h.hear();
    const { slots } = h.engine["deps"];
    slots.claimOne = betweenTheNo(slots.claimOne.bind(slots), null, () => (kind === JOBS ? heard(h, 0) : h.answerExec(0)));
    const { runId } = await h.start(flow(kind, "late"));
    await h.hear();
    expect(kind.began(h)).toEqual(expect.arrayContaining(["a", "b", "late"]));
    expect((await h.steps(runId)).get("late")?.status).toBe("waiting");
  });

  it("[TC-PDAUTO-584] goes to the front of the line then, to one step only, and nobody is asked again while there is none", async () => {
    const h = await made();
    const runs = await inLine(h, JOBS, "front", "next");
    const { slots } = h.engine["deps"];
    slots.claimOne = betweenTheNo(slots.claimOne.bind(slots), null, () => heard(h, 0));
    const { runId } = await h.start(flow(JOBS, "late"));
    await h.hear();
    expect(JOBS.began(h).slice(2)).toEqual(["front"]);
    expect(h.host.running).toBe(2);
    const all = { next: runs.next!, late: runId };
    const before = await looksOf(h, all);
    await h.hear();
    expect(await looksOf(h, all)).toEqual(before);
    for (const looks of before) expect(looks).toBeLessThanOrEqual(4);
    await JOBS.ends(h, 1);
    expect(JOBS.began(h).slice(2)).toEqual(["front", "next"]);
  });

  it.each([
    ["two commands", flow(JOBS, "a", "b")],
    ["two agent.run", engineFlow(["a", "b"].map((id) => ({ id, type: "agent.run", config: { hostId: HOST, prompt: id, timeLimitMinutes: 60 } })), [["start", "a"], ["start", "b"]])],
  ])("[TC-PDAUTO-584] %s that begin at the same moment do not hold each other back", async (_name, both) => {
    const h = await made();
    const { slots } = h.engine["deps"];
    const claim = slots.claimOne.bind(slots);
    const other = Promise.withResolvers<void>();
    let asked = 0;
    slots.claimOne = async (...args) => {
      if (++asked === 2) other.resolve();
      const place = await claim(...args);
      // The first has its place and has written nothing of its job: the other looks now, and is done before the first goes on.
      if (asked === 1) await Promise.race([other.promise, Bun.sleep(200)]);
      return place;
    };
    const { id } = await h.service.create(ORG, OWNER, both);
    const run = await h.service.runManual(ORG, id, OWNER, {});
    await h.rush();
    await h.hear();
    expect(h.host.starts).toHaveLength(2);
    expect([...(await h.steps(run.id)).values()].filter((step) => step.status === "waiting")).toHaveLength(2);
  });

  it("[TC-PDAUTO-584] a command that an earlier job holds back starts when that job went away as it was told to wait", async () => {
    const h = await made();
    const { runId, workflowId } = await h.start(flow(JOBS, "suite"));
    await h.hear();
    h.host.stubborn = true;
    await h.engine.cancel(await h.run(runId), by);
    await h.hear();
    const jobs = h.engine.agentRuns;
    jobs.earlier = betweenTheNo(jobs.earlier.bind(jobs), true, async () => { h.host.stubborn = false; await heard(h, 0); });
    const again = await h.again(workflowId);
    await h.hear();
    expect((await h.steps(again)).get("suite")?.status).toBe("waiting");
    expect(h.host.starts).toHaveLength(2);
  });

  it("[TC-PDAUTO-580] goes on when the step it was for was cancelled, or is gone, before it could look", async () => {
    for (const what of ["cancelled", "deleted"]) {
      const h = await made();
      const runs = await inLine(h, JOBS, "held", "next");
      h.host.end(h.host.starts[0]!.jobId, { stdout: "" });
      for (const state of h.host.outbox.splice(0)) await h.engine.agentRuns.take(HOST, state);
      if (what === "cancelled") await h.engine.cancel(await h.run(runs.held!), by);
      else await h.versions().manager.getRepository(WorkflowRun).delete({ id: runs.held! });
      await h.hear();
      expect(JOBS.began(h).slice(2), what).toEqual(["next"]);
    }
  });

  it("[TC-PDAUTO-580] goes past an agent.run that a busy host holds back, to a command that it does not", async () => {
    let cpuPct = 5;
    const h = await made(() => ({ resource: { cpuPct, memPct: 20, load1: 0.1 } as never }));
    await h.start(flow(JOBS, "a", "b"));
    const claude = [await h.start(runFlow()), await h.start(runFlow())];
    await h.start(flow(JOBS, "next"));
    await h.hear();
    cpuPct = 99;
    await JOBS.ends(h, 0);
    expect(JOBS.began(h)).toEqual(["a", "b", "next"]);
    for (const { runId } of claude) expect((await h.steps(runId)).get("work")).toMatchObject({ status: "waiting", dispatchId: null, output: { heldFor: expect.any(String) } });
    // The host has time again: they stand in line once more, the one that came first in front.
    cpuPct = 5;
    await h.later(MINUTE);
    expect(JOBS.began(h)).toHaveLength(3);
    for (const [at, { runId }] of claude.entries()) {
      await JOBS.ends(h, at + 1);
      expect(JOBS.began(h)).toHaveLength(4 + at);
      expect((await h.steps(runId)).get("work")?.dispatchId).toBe(h.host.starts.at(-1)!.jobId);
    }
  });
});

describe("a step that has its place on a host and is just writing its job down", () => {
  const begins: Array<[string, Json]> = [
    ["a command", flow(JOBS, "work")],
    ["an agent.run", engineFlow([{ id: "work", type: "agent.run", config: { hostId: HOST, prompt: "Fix it", timeLimitMinutes: 60 } }], [["start", "work"]])],
  ];
  /** `then` happens once, when a step has been given a place for its job and has not written the job down. */
  const betweenPlaceAndJob = (h: RunHarness, then: (stepId: string) => Promise<void>): void => {
    const { slots } = h.engine["deps"];
    const claim = slots.claimOne.bind(slots);
    let done = false;
    slots.claimOne = async (resources, asked) => {
      const place = await claim(resources, asked);
      if (!done && place !== null && asked.kind === "job") {
        done = true;
        await then(asked.holderId);
      }
      return place;
    };
  };
  const stopped = (h: RunHarness): string[] => h.host.frames.filter(({ type }) => type === "jobStop").map(({ id }) => id);
  /** The job runs on, its step waits for it, and hears its end. */
  const goesOn = async (h: RunHarness, runId: string): Promise<void> => {
    const { status, code, dispatchId } = (await h.steps(runId)).get("work")!;
    expect({ stopped: stopped(h), running: h.host.running, status, code }).toEqual({ stopped: [], running: 1, status: "waiting", code: null });
    expect(dispatchId).toBe(h.jobId());
    h.host.end(h.jobId());
    await h.hear();
    expect((await h.steps(runId)).get("work")?.status).toBe("succeeded");
    expect(await h.engine["deps"].slots.ofKind("job", HOST)).toEqual([]);
  };

  it.each(begins)("[TC-PDAUTO-599] %s: its host, asked about its jobs at that moment, is told to stop none", async (_name, raw) => {
    for (const woken of [false, true]) {
      const h = await made();
      betweenPlaceAndJob(h, async (stepId) => {
        // Something else the step might have waited for can wake it at any time, and that is written on it.
        if (woken) await h.engine.agentRuns["deps"].wake(stepId);
        await h.engine.agentRuns.ready(HOST);
        for (const state of h.host.outbox.splice(0)) await h.engine.agentRuns.take(HOST, state);
      });
      const { runId } = await h.start(raw);
      await h.hear();
      await goesOn(h, runId);
    }
  });

  it.each(begins)("[TC-PDAUTO-599] %s: neither is it when what it runs was read at that moment and it is told after the start", async (_name, raw) => {
    const h = await made();
    const jobs = h.engine.agentRuns;
    const started = Promise.withResolvers<void>();
    const { port } = h.host;
    const start = port.start;
    port.start = (...args) => { const sent = start(...args); started.resolve(); return sent; };
    let asked = Promise.resolve();
    betweenPlaceAndJob(h, async () => {
      const read = Promise.withResolvers<void>();
      const jobsOn = jobs["jobsOn"].bind(jobs);
      jobs["jobsOn"] = async (...args) => {
        jobs["jobsOn"] = jobsOn;
        const found = await jobsOn(...args);
        read.resolve();
        await started.promise;
        return found;
      };
      asked = jobs.ready(HOST);
      await read.promise;
    });
    const { runId } = await h.start(raw);
    await asked;
    await h.hear();
    await goesOn(h, runId);
  });

  it.each(begins)("[TC-PDAUTO-599] %s: the place of a server that stopped there is given back, and the step has one", async (_name, raw) => {
    const h = await made();
    let left = "";
    const gone = Promise.withResolvers<void>();
    betweenPlaceAndJob(h, async () => {
      left = (await h.engine["deps"].slots.ofKind("job", HOST))[0]!.id;
      gone.resolve();
      // That server does nothing more.
      await new Promise<void>(() => undefined);
    });
    const { id } = await h.service.create(ORG, OWNER, raw);
    const run = await h.service.runManual(ORG, id, OWNER, {});
    void h.drain();
    await gone.promise;
    await h.later(3 * MINUTE);
    await h.later(2 * MINUTE);
    expect(stopped(h)).toEqual([left]);
    expect((await h.engine["deps"].slots.ofKind("job", HOST)).map((place) => place.id)).toEqual([h.jobId()]);
    expect((await h.steps(run.id)).get("work")).toMatchObject({ status: "waiting", dispatchId: h.jobId() });
  });
});
