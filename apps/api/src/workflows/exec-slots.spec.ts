import { afterEach, describe, expect, it } from "bun:test";
import type { ExecResult } from "@pdmux/protocol";

import { AutomationSlot } from "../automation/automation-slot.entity";
import { cleanEngineRuns, engineRun, flow, HOST, type EngineRun } from "./engine-run.fixture";
import realJudgeResult from "./fixtures/judge-result.json";
import { HOST_EXEC_CAPACITY } from "./workflow-engine";
import type { WorkflowRun } from "./workflow.entity";

/** How many commands the workflows run on one host at once, also when an answer comes after its step gave it up. */
afterEach(cleanEngineRuns);

const person = { id: "owner", name: "Owner" };
const result = (stdout = ""): ExecResult => ({ commandId: "c", exitCode: 0, stdout, stderr: "", truncated: false, timedOut: false, code: null, message: "" }) as unknown as ExecResult;
const verdict = result(JSON.stringify({ ...realJudgeResult, result: "{}", structured_output: { choice: "ready", reason: "Done" } }));
const command = (name: string) => flow([{ id: "run", type: "host.exec", config: { hostId: HOST, command: name } }], [["start", "run"]]);
const judge = flow([{ id: "run", type: "agent.judge", config: { hostId: HOST, prompt: "Is it ready?", timeoutSec: 30, choices: [{ id: "ready", description: "Go on" }, { id: "hold", description: "Stop" }] } }], [["start", "run"]]);
/** A judge that asks three times. */
const votes = flow([{ id: "run", type: "agent.judge", config: { hostId: HOST, prompt: "Is it ready?", votes: 3, undecided: "hold", choices: [{ id: "ready", description: "Go on", unanimous: true }, { id: "hold", description: "Stop" }] } }], [["start", "run"]]);

interface Busy {
  f: EngineRun;
  /** The commands the host was sent, in order, and how to answer each. */
  sent: string[];
  answer(index: number, what: ExecResult): Promise<void>;
  places(): Promise<string[]>;
  step(run: WorkflowRun): Promise<{ status: string; code: string | null }>;
}
async function busy(): Promise<Busy> {
  const sent: string[] = [];
  const answers: Array<(what: ExecResult) => void> = [];
  const f = await engineRun({ exec: { run: (_organizationId, _hostId, input) => new Promise<ExecResult>((done) => { sent.push(input.command); answers.push(done); }) } });
  f.held = true;
  return {
    f, sent,
    async answer(index, what) {
      answers[index]!(what);
      // It is recorded off the job that sent it.
      for (let quiet = 0; quiet < 5; quiet++) {
        await Bun.sleep(2);
        await f.settle();
      }
    },
    places: async () => (await f.db.getRepository(AutomationSlot).find({ where: { hostId: HOST } })).map((slot) => slot.resource).sort(),
    async step(run) {
      const step = (await f.steps(run.id)).get("run");
      return { status: step!.status, code: step!.code };
    },
  };
}

describe("the places of a host's commands", () => {
  it("[TC-PDAUTO-240] a late answer leaves the place of the command that a retry sent, so no more run than there are places", async () => {
    for (const [first, late] of [[command("build"), result()], [judge, verdict]] as const) {
      const h = await busy();
      const run = await h.f.start(first);
      // The host says nothing until the step has given it up, and a person asks again.
      h.f.clock.now += 60 * 60_000;
      await h.f.engine.sweep();
      await h.f.settle();
      const now = await h.f.run(run.id);
      expect(await h.step(run)).toMatchObject({ status: "needs-attention", code: "EXEC_UNCONFIRMED" });
      expect(await h.places()).toEqual([]);
      await h.f.engine.retryStep(now, (await h.f.steps(run.id)).get("run")!, now.revision, person);
      await h.f.settle();
      const second = await h.f.start(command("second"));
      const third = await h.f.start(command("third"));
      const full = Array.from({ length: HOST_EXEC_CAPACITY }, (_, index) => `host:${HOST}:exec#${index}`);
      expect([h.sent.slice(2), await h.places(), (await h.step(third)).status]).toEqual([["second"], full, "queued"]);

      await h.answer(0, late);
      expect([h.sent.slice(2), await h.places(), (await h.step(run)).status, (await h.step(third)).status]).toEqual([["second"], full, "waiting", "queued"]);

      // The retried command's own answer does give its place back, and the one in line takes it.
      await h.answer(1, late);
      expect([(await h.step(run)).status, (await h.step(second)).status, h.sent.slice(2)]).toEqual(["succeeded", "waiting", ["second", "third"]]);
      await h.answer(2, result());
      await h.answer(3, result());
      expect([(await h.step(second)).status, (await h.step(third)).status, await h.places()]).toEqual(["succeeded", "succeeded", []]);
    }
  });

  it("[TC-PDAUTO-240] a judge that asks several times holds one place, also when another loop is at its step meanwhile", async () => {
    const one = [`host:${HOST}:exec#0`];
    // An answer's place is given back by whoever recorded it (the first time), then by whoever counts it (the second): in turn,
    // another loop counts the answer and asks the next question just before.
    for (const when of [1, 2]) {
      const h = await busy();
      const run = await h.f.start(votes);
      const stepId = (await h.f.steps(run.id)).get("run")!.id;
      const meanwhile: Array<[number, string[]]> = [];
      let given = 0;
      for (const name of ["release", "releaseClaim"] as const) {
        const real = h.f.slots[name].bind(h.f.slots);
        h.f.slots[name] = async (id) => {
          if (++given === when) {
            for (let loop = when; loop <= 2; loop++) await h.f.engine.step({ stepId });
            meanwhile.push([h.sent.length, await h.places()]);
          }
          return real(id);
        };
      }
      await h.answer(0, verdict);
      expect([when, meanwhile]).toEqual([when, [[2, one]]]);
      expect([h.sent.length, await h.places(), (await h.step(run)).status]).toEqual([2, one, "waiting"]);
      await h.answer(1, verdict);
      expect([h.sent.length, await h.places()]).toEqual([3, one]);
      await h.answer(2, verdict);
      expect([(await h.step(run)).status, h.sent.length, await h.places()]).toEqual(["succeeded", 3, []]);
    }
  });

  it("[TC-PDAUTO-263] a loop that comes too late to ask gives back the place it took, not that of the question another has sent", async () => {
    const h = await busy();
    const run = await h.f.start(votes);
    const stepId = (await h.f.steps(run.id)).get("run")!.id;
    const full = Array.from({ length: HOST_EXEC_CAPACITY }, (_, index) => `host:${HOST}:exec#${index}`);
    const real = h.f.slots.claimOne.bind(h.f.slots);
    let second: WorkflowRun | undefined;
    const meanwhile: unknown[] = [];
    h.f.slots.claimOne = async (...wanted) => {
      const place = await real(...wanted);
      if (meanwhile.length > 0) return place;
      meanwhile.push(place);
      // Held up here for so long that its step looks abandoned: the sweep hands it on, and the other loop asks.
      h.f.clock.now += 121_000;
      await h.f.engine.sweep();
      await h.f.engine.step({ stepId });
      second = await h.f.start(command("second"));
      meanwhile.push(h.sent.length, await h.places(), (await h.step(second)).status);
      return place;
    };
    await h.answer(0, verdict);
    expect(meanwhile).toEqual([full[0], 2, full, "queued"]);
    // The one in line takes the place that came back, and the next one waits: the host runs as many as it has places for.
    const third = await h.f.start(command("third"));
    expect([h.sent, await h.places()]).toEqual([["claude", "claude", "second"], full]);
    expect([(await h.step(run)).status, (await h.step(second!)).status, (await h.step(third)).status]).toEqual(["waiting", "waiting", "queued"]);
    await h.answer(1, verdict);
    await h.answer(2, result());
    expect([(await h.step(second!)).status, h.sent.slice(3).sort()]).toEqual(["succeeded", ["claude", "third"]]);
  });
});
