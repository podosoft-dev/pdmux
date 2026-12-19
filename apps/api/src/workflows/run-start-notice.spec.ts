import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { cleanEngineRuns, engineRun, flow, HOST, ORG, OWNER, type EngineRun, type Json } from "./engine-run.fixture";
import { FLOW_STEP_JOB } from "./workflow-engine";
import { WorkflowStep } from "./workflow.entity";

/** A run is announced once, when its first step that acts is made: wherever that step is, in a repeat group too. */
setDefaultTimeout(20_000);
afterEach(cleanEngineRuns);

const command = (id: string, config: Json = {}, extra: Json = {}): Json => ({ id, type: "host.exec", config: { hostId: HOST, command: id, ...config }, ...extra });
const inside = { group: "loop" };
const loop = { id: "loop", type: "repeat", config: { max: 3 } };
const look = (id: string, extra: Json = {}): Json => command(id, { readOnly: true }, extra);

interface Told {
  f: EngineRun;
  /** The starts and ends that were announced, in order. */
  events: string[];
  /** The server stops and starts again, and goes on telling. */
  restart(): void;
  /** Saves `raw` and starts it on a server that stops while it says that the run began; a minute later another one is there. */
  stopped(raw: Json): Promise<string>;
}

async function told(): Promise<Told> {
  const f = await engineRun();
  const events: string[] = [];
  const listen = (stops = false): void => f.engine.setPorts({ events: {
    run: (_run, what) => (stops ? new Promise<void>(() => undefined) : void events.push(what)), stepFailed: () => undefined, approval: () => undefined, reminded: () => undefined, decided: () => undefined,
  } });
  listen();
  const restart = (): void => { f.restart(); listen(); };
  return {
    f, events, restart,
    async stopped(raw) {
      listen(true);
      const workflow = await f.service.create(ORG, OWNER, raw);
      const { id } = await f.service.runManual(ORG, workflow.id, OWNER, {});
      void f.settle();
      await Bun.sleep(50);
      expect(events).toEqual([]);
      restart();
      return id;
    },
  };
}

describe("the start of a run whose first acting step is in a repeat group", () => {
  it("[TC-PDAUTO-533] is announced once, wherever in the group that step is and however many passes there are", async () => {
    const shapes: Array<[string, Json]> = [
      ["the first step of the group", flow([loop, command("act", {}, inside)], [["start", "loop"], ["act", "loop"]])],
      ["a later step of a pass", flow([loop, look("see", inside), command("act", {}, inside)], [["start", "loop"], ["see", "act"], ["act", "loop"]])],
      ["a step only the second pass runs", flow([loop, { id: "once", type: "condition", config: { left: "{{ repeat.loop.pass }}", op: "eq", right: "1" }, ...inside }, look("see", inside), command("act", {}, inside)],
        [["start", "loop"], ["once", "see", "true"], ["once", "act", "false"], ["see", "loop"], ["act", "loop"]])],
      ["one beside a step outside it", flow([command("out"), loop, command("act", {}, inside), command("after")], [["start", "out"], ["start", "loop"], ["act", "loop"], ["loop", "after", "exhausted"]])],
      ["one after a step that acted", flow([command("out"), loop, command("act", {}, inside)], [["start", "out"], ["out", "loop"], ["act", "loop"]])],
    ];
    for (const [shape, raw] of shapes) {
      const t = await told();
      await t.f.start(raw);
      expect({ shape, events: t.events }).toEqual({ shape, events: ["running", "succeeded"] });
    }
  });

  it("[TC-PDAUTO-533] is not announced when the group only looks", async () => {
    const t = await told();
    await t.f.start(flow([loop, look("see", inside)], [["start", "loop"], ["see", "loop"]]));
    expect(t.events).toEqual([]);
  });

  it("[TC-PDAUTO-533] is not announced again after a restart, nor when a person tries the step again", async () => {
    const t = await told();
    t.f.answers.set("act", { exitCode: 2 });
    const { id } = await t.f.start(flow([loop, { id: "wait", type: "delay", config: { ms: 60_000 }, ...inside }, command("act", {}, inside)], [["start", "loop"], ["wait", "act"], ["act", "loop"]]));
    t.restart();
    t.f.clock.now += 60_000;
    await t.f.sweep();
    await t.f.settle();
    expect(t.events).toEqual(["running", "failed"]);
    t.restart();
    t.f.answers.set("act", { exitCode: 0 });
    await t.f.service.retryStep(ORG, id, (await t.f.steps(id)).get("act")!.id, OWNER, (await t.f.run(id)).revision);
    await t.f.settle();
    for (let pass = 2; pass <= 3; pass++) {
      t.f.clock.now += 60_000;
      await t.f.sweep();
      await t.f.settle();
    }
    expect((await t.f.run(id)).status).toBe("succeeded");
    expect(t.events).toEqual(["running", "failed", "succeeded"]);
  });
});

describe("the start of a run whose server stopped before it had said so", () => {
  const goOn = async (t: Told): Promise<void> => {
    t.f.clock.now += 61_000;
    await t.f.sweep();
    await t.f.settle();
  };

  it("[TC-PDAUTO-553] is announced once by the server that comes after it, wherever the first acting step is", async () => {
    const shapes: Array<[string, Json]> = [
      ["outside a group", flow([command("act"), command("then")], [["start", "act"], ["act", "then"]])],
      ["one of two made together", flow([command("one"), command("two")], [["start", "one"], ["start", "two"]])],
      ["after steps that only look", flow([look("see"), command("act")], [["start", "see"], ["see", "act"]])],
      ["the first step of a group", flow([loop, command("act", {}, inside)], [["start", "loop"], ["act", "loop"]])],
      ["a later step of a pass", flow([loop, look("see", inside), command("act", {}, inside)], [["start", "loop"], ["see", "act"], ["act", "loop"]])],
    ];
    for (const [shape, raw] of shapes) {
      const t = await told();
      const id = await t.stopped(raw);
      for (let minute = 0; minute < 3; minute++) await goOn(t);
      expect({ shape, status: (await t.f.run(id)).status, events: t.events }).toEqual({ shape, status: "succeeded", events: ["running", "succeeded"] });
    }
  });

  it("[TC-PDAUTO-553] is not announced for a later step that nobody woke", async () => {
    const t = await told();
    const { id } = await t.f.start(flow([command("act"), { id: "wait", type: "delay", config: { ms: 60_000 } }, command("then")], [["start", "act"], ["act", "wait"], ["wait", "then"]]));
    t.f.lost.job = FLOW_STEP_JOB;
    t.f.clock.now += 60_000;
    await t.f.engine.step({ stepId: (await t.f.steps(id)).get("wait")!.id });
    await t.f.settle();
    const then = (await t.f.steps(id)).get("then")!;
    expect(then.status).toBe("queued");
    // As when the server stopped between making the step and waking it.
    await t.f.db.getRepository(WorkflowStep).update({ id: then.id }, { wakes: 0, updatedAt: then.updatedAt });
    t.f.lost.job = null;
    t.restart();
    await goOn(t);
    expect((await t.f.run(id)).status).toBe("succeeded");
    expect(t.events).toEqual(["running", "succeeded"]);
  });

  it("[TC-PDAUTO-553] is not announced again when it had been, and only what woke the step was lost", async () => {
    const t = await told();
    t.f.lost.job = FLOW_STEP_JOB;
    const { id } = await t.f.start(flow([command("act")], [["start", "act"]]));
    expect((await t.f.steps(id)).get("act")?.status).toBe("queued");
    expect(t.events).toEqual(["running"]);
    t.f.lost.job = null;
    t.restart();
    await goOn(t);
    expect((await t.f.run(id)).status).toBe("succeeded");
    expect(t.events).toEqual(["running", "succeeded"]);
  });
});
