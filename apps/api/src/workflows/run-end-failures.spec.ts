import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { cleanEngineRuns, engineRun, flow, HOST, ORG, OWNER, type EngineRun, type Json } from "./engine-run.fixture";

/** A failure whose `failure` edge leads to a step that the end of the run comes before: nobody took it, so it is told. */
setDefaultTimeout(20_000);
afterEach(cleanEngineRuns);

type Edges = Array<[string, string, string?]>;
const command = (id: string, extra: Json = {}): Json => ({ id, type: "host.exec", config: { hostId: HOST, command: id }, ...extra });
const wait = (id: string, seconds: number, extra: Json = {}): Json => ({ id, type: "delay", config: { ms: seconds * 1_000 }, ...extra });
const loop = { id: "loop", type: "repeat", config: { max: 2 } };
const inside = { group: "loop" };

/** Runs `raw` with `bad` and `worse` failing; `pass` lets time go on. `events`: what was told, in order. */
async function told(raw: Json): Promise<{ f: EngineRun; id: string; events: string[]; pass(seconds: number): Promise<void> }> {
  const f = await engineRun();
  const events: string[] = [];
  f.engine.setPorts({ events: { run: (_run, what) => void events.push(what), stepFailed: (_run, step) => void events.push(`${step.nodeId} failed`), approval: () => undefined, reminded: () => undefined, decided: () => undefined } });
  for (const id of ["bad", "worse"]) f.answers.set(id, { exitCode: 2 });
  const { id } = await f.start(raw);
  return { f, id, events, async pass(seconds) { f.clock.now += seconds * 1_000; await f.sweep(); await f.settle(); } };
}
/** Half a minute in, `worse` fails with nothing to take it, and the run ends. */
const ends: Json[] = [wait("half", 30), command("worse")];
const ending: Edges = [["start", "half"], ["half", "worse"]];

describe("a failure the run ended before anybody took", () => {
  it("[TC-PDAUTO-562] is told once, outside a group, in an open pass, and of a group", async () => {
    const shapes: Array<[string, string, Json]> = [
      ["outside a group", "bad failed", flow([command("bad"), wait("other", 60), command("mend"), ...ends], [["start", "bad"], ["start", "other"], ["bad", "mend", "failure"], ["other", "mend"], ...ending])],
      ["in an open pass", "bad failed", flow([loop, command("in", inside), command("bad", inside), wait("other", 60, inside), command("mend", inside), ...ends], [["start", "loop"], ["in", "bad"], ["in", "other"], ["bad", "mend", "failure"], ["other", "mend"], ...ending])],
      ["asking for a pass that never came", "bad failed", flow([loop, command("in", inside), command("bad", inside), wait("other", 60, inside), ...ends], [["start", "loop"], ["in", "bad"], ["in", "other"], ["bad", "loop", "failure"], ...ending])],
      ["left to a group that never ended", "bad failed", flow([loop, command("in", inside), command("bad", inside), wait("other", 60, inside), command("mend"), ...ends], [["start", "loop"], ["in", "bad"], ["in", "other"], ["loop", "mend", "failure"], ...ending])],
      ["of a group", "loop failed", flow([loop, command("bad", inside), wait("other", 60), command("mend"), ...ends], [["start", "loop"], ["start", "other"], ["loop", "mend", "failure"], ["other", "mend"], ...ending])],
    ];
    for (const [shape, first, raw] of shapes) {
      const t = await told(raw);
      expect({ shape, events: t.events }).toEqual({ shape, events: ["running"] });
      await t.pass(30);
      for (let minute = 0; minute < 3; minute++) await t.pass(60);
      expect({ shape, events: [...t.events].sort() }).toEqual({ shape, events: ["running", first, "worse failed", "failed"].sort() });
    }
  });

  it("[TC-PDAUTO-562] is no news where a step took it, or the step itself goes on", async () => {
    for (const raw of [
      flow([command("bad"), command("mend"), ...ends], [["start", "bad"], ["bad", "mend", "failure"], ...ending]),
      flow([command("bad", { onError: "continue" }), wait("other", 60), command("then"), ...ends], [["start", "bad"], ["start", "other"], ["bad", "then"], ["other", "then"], ...ending]),
    ]) {
      const t = await told(raw);
      await t.pass(30);
      expect(t.events).toEqual(["running", "worse failed", "failed"]);
    }
  });

  it("[TC-PDAUTO-562] is told when a person cancels the run, and not again when a run opened again ends again", async () => {
    const cancelled = await told(flow([command("bad"), wait("other", 60), command("mend")], [["start", "bad"], ["start", "other"], ["bad", "mend", "failure"], ["other", "mend"]]));
    await cancelled.f.service.cancelRun(ORG, cancelled.id, OWNER);
    await cancelled.f.settle();
    expect(cancelled.events).toEqual(["running", "bad failed", "cancelled"]);

    const t = await told(flow([command("bad"), command("mend"), ...ends], [["start", "bad"], ["bad", "mend", "failure"], ["worse", "mend"], ...ending]));
    await t.pass(30);
    expect(t.events).toEqual(["running", "worse failed", "bad failed", "failed"]);
    const again = async (): Promise<void> => {
      await t.f.service.retryStep(ORG, t.id, (await t.f.steps(t.id)).get("worse")!.id, OWNER, (await t.f.run(t.id)).revision);
      await t.f.settle();
    };
    await again();
    expect(t.events.slice(4)).toEqual(["worse failed", "failed"]);
    t.f.answers.set("worse", { exitCode: 0 });
    await again();
    expect(t.events.slice(6)).toEqual(["succeeded"]);
  });
});
