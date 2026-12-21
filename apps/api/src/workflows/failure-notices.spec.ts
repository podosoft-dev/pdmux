import { afterEach, describe, expect, it } from "bun:test";

import type { PdmuxNotice } from "../notifications/pdmux-notices";
import { WorkflowNotices } from "../notifications/workflow-notices";
import { cleanEngineRuns, engineRun, flow, HOST, ORG, OWNER, type EngineRun, type Json } from "./engine-run.fixture";
import type { EngineDependencies, WorkflowEvents } from "./workflow-engine";
import { Workflow, WorkflowRun, WorkflowStep, WorkflowVersion } from "./workflow.entity";

/** Who is told when a step fails: nobody when the workflow goes on from it, the run's people when it does not. */
afterEach(cleanEngineRuns);

const command = (id: string, extra: Json = {}): Json => ({ id, type: "host.exec", config: { hostId: HOST, command: id }, ...extra });

/** An engine whose events become the notices every channel is sent from. `bad` exits 2, every other command 0. */
interface Told {
  f: EngineRun;
  events: string[];
  messages: string[];
  /** Puts the notices on the engine that is there now, as a server does when it starts. `as` changes what hears the events. */
  listen(as?: (events: WorkflowEvents) => WorkflowEvents): void;
  /** Every notice that is on its way is out: no job waits for one, and how long one takes is the database's. */
  heard(): Promise<void>;
}

async function told(extra: Parameters<typeof engineRun>[0] = {}): Promise<Told> {
  const f = await engineRun(extra);
  const sent: PdmuxNotice[] = [];
  const notices = new WorkflowNotices({ emit: async (notice) => { sent.push(notice); } }, {
    workflows: f.db.getRepository(Workflow),
    versions: f.db.getRepository(WorkflowVersion),
    steps: f.db.getRepository(WorkflowStep),
    authority: { ceilingFor: async () => "admin" },
    decide: (step, option, by) => f.engine.decide(step, option, by),
    userName: async () => null,
    now: () => f.clock.now,
  });
  const going = new Set<Promise<void>>();
  const out = (notice: Promise<void>): Promise<void> => {
    const gone: Promise<void> = notice.finally(() => going.delete(gone));
    going.add(gone);
    return gone;
  };
  const events: WorkflowEvents = {
    run: (run, status, code, paused) => out(notices.run(run, status, code, paused)),
    stepFailed: (run, step, code) => out(notices.stepFailed(run, step, code)),
    approval: () => undefined, reminded: () => undefined, decided: () => undefined,
  };
  const listen: Told["listen"] = (as = (one) => one) => f.engine.setPorts({ notifier: notices, events: as(events) });
  listen();
  f.answers.set("bad", { exitCode: 2 });
  return {
    f, listen,
    heard: async () => { while (going.size > 0) await Promise.all(going); },
    get events() { return sent.map((notice) => notice.event); },
    get messages() { return sent.map((notice) => notice.message); },
  };
}
/**
 * The server goes on until it is about to tell of a failed step, and stops there: it has noted which one, and nobody hears of it. The
 * next server takes over.
 */
async function stopsBeforeTelling(t: Told): Promise<void> {
  const about = Promise.withResolvers<void>();
  t.listen((events) => ({ ...events, stepFailed: () => { about.resolve(); return new Promise<void>(() => undefined); } }));
  void t.f.settle();
  await about.promise;
  t.f.restart();
  t.listen();
}
/** Runs `raw` to its end. */
async function ran(raw: Json): Promise<{ status: string; cleanup: string; code: string | null; events: string[]; messages: string[] }> {
  const t = await told();
  const run = await t.f.start(raw);
  await t.heard();
  const { status, cleanupStatus, code } = await t.f.run(run.id);
  return { status, cleanup: cleanupStatus, code, events: t.events, messages: t.messages };
}
const START = "workflow.run.started";
const STEP = "workflow.step.failed";

describe("a failed step the workflow goes on from is not announced", () => {
  it("[TC-PDAUTO-700] identifies the call and step without sending the contents of the block", async () => {
    const one = await ran(flow([{ id: "review", type: "block.call", config: { block: "check" } }], [["start", "review"]], {
      blocks: [{
        id: "check", name: "Private work", inputs: [], entry: "bad",
        nodes: [command("bad", { name: "Private check" })], edges: [], exits: [{ from: "bad", when: "success", result: "done" }],
      }],
    }));
    expect(one.messages[1]).toContain("review › bad");
    expect(one.messages[1]).not.toContain("Private");
  });

  it("[TC-PDAUTO-489] says nothing of a failure its own edge, a default edge or onError takes, and the run ends as it does", async () => {
    const ways: Array<[string, Json]> = [
      ["an edge of its own", flow([command("bad"), command("mend")], [["start", "bad"], ["bad", "mend", "failure"]])],
      ["a default edge", flow([command("bad"), command("mend")], [["start", "bad"], ["bad", "mend"]], { defaults: { any: { failure: "mend" } } })],
      ["onError continue", flow([command("bad", { onError: "continue" }), command("mend")], [["start", "bad"], ["bad", "mend"]])],
    ];
    for (const [way, raw] of ways) {
      const one = await ran(raw);
      expect({ way, status: one.status, events: one.events }).toEqual({ way, status: "succeeded", events: [START, "workflow.run.succeeded"] });
    }
  });

  it("[TC-PDAUTO-489] says which step failed, and that the run did, when nothing takes the failure", async () => {
    const one = await ran(flow([command("bad"), command("next")], [["start", "bad"], ["bad", "next"]]));
    expect(one).toMatchObject({ status: "failed", code: "EXIT_NONZERO", events: [START, STEP, "workflow.run.failed"] });
    expect(one.messages[1]).toContain("EXIT_NONZERO");
  });

  it("[TC-PDAUTO-489] tells of the step that fails after a taken failure, not of the taken one", async () => {
    const t = await told();
    t.f.answers.set("mend", { exitCode: 3 });
    const run = await t.f.start(flow([command("bad"), command("mend")], [["start", "bad"], ["bad", "mend", "failure"]]));
    await t.heard();
    expect((await t.f.run(run.id)).status).toBe("failed");
    expect(t.events).toEqual([START, STEP, "workflow.run.failed"]);
    expect(t.messages[1]).toContain("mend");
    expect(t.messages[1]).not.toContain("bad");
  });

  it("[TC-PDAUTO-489] asks a repeat group's edge for a step inside it, and tells of the step when the group has none", async () => {
    const group = (edges: Array<[string, string, string?]>): Json =>
      flow([command("first"), { id: "loop", type: "repeat", config: { max: 2 } }, command("bad", { group: "loop" }), command("mend")], [["start", "first"], ["first", "loop"], ["loop", "mend", "done"], ...edges]);
    expect(await ran(group([["loop", "mend", "failure"]]))).toMatchObject({ status: "succeeded", events: [START, "workflow.run.succeeded"] });
    expect(await ran(group([]))).toMatchObject({ status: "failed", events: [START, STEP, "workflow.run.failed"] });
  });

  it("[TC-PDAUTO-489] tells of the last pass's failure when it asks for a pass that is not there and no edge says so", async () => {
    const group = (edges: Array<[string, string, string?]>): Json =>
      flow([command("first"), { id: "loop", type: "repeat", config: { max: 3 } }, command("bad", { group: "loop" }), command("mend")], [["start", "first"], ["first", "loop"], ["bad", "loop", "failure"], ["loop", "mend", "done"], ...edges]);
    // Two failures were tried again; the third ended the group, and the run goes on as if it had done well.
    const silent = await ran(group([]));
    expect(silent.events.filter((event) => event === STEP)).toHaveLength(1);
    expect((await ran(group([["loop", "mend", "exhausted"]]))).events).toEqual([START, "workflow.run.succeeded"]);
  });

  it("[TC-PDAUTO-489] tells of a failed clean-up step, whose end nobody is told of, unless the clean-up takes it", async () => {
    const cleanup = (edges: Array<[string, string, string?]>): Json =>
      flow([command("stop"), { id: "clean", type: "cleanup.start" }, command("bad"), command("mend")], [["start", "stop"], ["clean", "bad"], ...edges]);
    const run = async (raw: Json): Promise<{ events: string[]; cleanup: string }> => {
      const t = await told();
      t.f.answers.set("stop", { exitCode: 9 });
      const { id } = await t.f.start(raw);
      await t.heard();
      return { events: t.events, cleanup: (await t.f.run(id)).cleanupStatus };
    };
    expect(await run(cleanup([["bad", "mend"]]))).toEqual({ cleanup: "failed", events: [START, STEP, "workflow.run.failed", STEP] });
    expect(await run(cleanup([["bad", "mend", "failure"]]))).toEqual({ cleanup: "succeeded", events: [START, STEP, "workflow.run.failed"] });
  });
});

describe("a failure in a repeat group whose edge led to no step that ran", () => {
  const HALF_MINUTE = 30_000;
  const inside = { group: "loop" };
  /** In each pass `bad` fails for good half a minute after `beside`, which `ends` the pass, is over; its failure leads to `mend`. */
  const passes = (ends: Array<[string, string, string?]>, max = 2, beside: Json = command("beside", inside)): Json => flow([
    { id: "loop", type: "repeat", config: { max } }, command("first", inside), command("bad", { ...inside, retry: { attempts: 1, delayMs: HALF_MINUTE } }), beside, command("mend", inside), ...(ends.some(([, to]) => to === "after") ? [command("after")] : []),
  ], [["start", "loop"], ["first", "bad"], ["first", "beside"], ["bad", "mend", "failure"], ...ends]);
  const leaving = command("beside", { ...inside, config: { hostId: HOST, command: "beside", outcomes: [{ name: "enough", when: { exit: 0 } }] } });
  const pass = async (t: Told, times = 1): Promise<void> => {
    for (let one = 0; one < times; one++) {
      t.f.clock.now += HALF_MINUTE;
      await t.f.settle();
      await t.heard();
    }
  };
  const mended = async (t: { f: EngineRun }, runId: string): Promise<boolean> => (await t.f.steps(runId)).has("mend");

  it("[TC-PDAUTO-546] is announced once when another step asks for the next pass, in each pass it happens", async () => {
    const t = await told();
    const { id } = await t.f.start(passes([["beside", "loop"]]));
    expect(t.events).toEqual([START]);
    await pass(t);
    expect(t.events).toEqual([START, STEP]);
    expect(t.messages[1]).toContain("bad");
    // The last pass has no next one, and the group goes on as if its steps had done well.
    await pass(t);
    expect(t.events).toEqual([START, STEP, STEP, "workflow.run.succeeded"]);
    expect(await mended(t, id)).toBe(false);
  });

  it("[TC-PDAUTO-546] is announced when another step leaves the group by a branch, and when one fails", async () => {
    const t = await told();
    const left = await t.f.start(passes([["loop", "after", "enough"]], 2, leaving));
    await pass(t);
    expect(await t.f.run(left.id)).toMatchObject({ status: "succeeded" });
    expect(t.events).toEqual([START, STEP, "workflow.run.succeeded"]);
    expect(await mended(t, left.id)).toBe(false);

    const both = await told();
    both.f.answers.set("beside", { exitCode: 3 });
    const failed = await both.f.start(passes([]));
    await pass(both);
    expect(await both.f.run(failed.id)).toMatchObject({ status: "failed" });
    expect(both.events).toEqual([START, STEP, STEP, "workflow.run.failed"]);
    expect([both.messages[1], both.messages[2]]).toEqual([expect.stringContaining("beside"), expect.stringContaining("bad")]);
  });

  it("[TC-PDAUTO-546] is no news where its edge led on: to a step that ran, to the next pass, or out by the group's exhausted edge", async () => {
    const runs = await told();
    const { id } = await runs.f.start(passes([["mend", "loop"]]));
    await pass(runs, 2);
    expect(await mended(runs, id)).toBe(true);
    expect(runs.events).toEqual([START, "workflow.run.succeeded"]);

    const again = await told();
    await again.f.start(passes([["bad", "loop", "failure"], ["beside", "loop"], ["loop", "after", "exhausted"]]));
    await pass(again, 2);
    expect(again.events).toEqual([START, "workflow.run.succeeded"]);
  });

  it("[TC-PDAUTO-546] is announced once across a restart, also when the server stopped before it had said so", async () => {
    // The pass ends with another one, and it ends the group.
    for (const raw of [passes([["beside", "loop"]]), passes([["loop", "after", "enough"]], 2, leaving)]) {
      const t = await told();
      const { id } = await t.f.start(raw);
      t.f.clock.now += HALF_MINUTE;
      await stopsBeforeTelling(t);
      for (let minute = 0; minute < 3; minute++) {
        t.f.clock.now += 61_000;
        await t.f.sweep();
        await t.f.settle();
        await t.heard();
      }
      expect((await t.f.run(id)).status).toBe("succeeded");
      const bad = await t.f.db.getRepository(WorkflowStep).count({ where: { runId: id, nodeId: "bad" } });
      expect(t.events).toEqual([START, ...Array.from({ length: bad }, () => STEP), "workflow.run.succeeded"]);
      t.f.restart();
      t.listen();
      t.f.clock.now += 120_000;
      await t.f.sweep();
      await t.f.settle();
      expect(t.events.filter((event) => event === STEP)).toHaveLength(bad);
    }
  });
});

describe("failures of one pass that its steps leave to the repeat group", () => {
  const inside = { group: "loop" };
  /** Every step of `fails` runs after `first`, beside the others, and exits 2; `taken`: the group's failure leads on to `after`. */
  const passWith = (fails: string[], taken: boolean): Json => flow(
    [{ id: "loop", type: "repeat", config: { max: 2 } }, command("first", inside), ...fails.map((id) => command(id, inside)), ...(taken ? [command("after")] : [])],
    [["start", "loop"], ...fails.map((id): [string, string] => ["first", id]), ...(taken ? [["loop", "after", "failure"] as [string, string, string]] : [])],
  );
  const failing = async (fails: string[]): Promise<Told> => {
    const t = await told();
    for (const id of fails) t.f.answers.set(id, { exitCode: 2 });
    return t;
  };

  it("[TC-PDAUTO-581] are told once each but for the one the group fails with, from which the workflow goes on", async () => {
    const cases: Array<[string[], string[]]> = [[["bad"], []], [["bad", "worse"], ["worse"]], [["bad", "worse", "worst"], ["worse", "worst"]]];
    for (const [fails, heard] of cases) {
      const t = await failing(fails);
      const { id } = await t.f.start(passWith(fails, true));
      await t.heard();
      expect(await t.f.run(id)).toMatchObject({ status: "succeeded" });
      expect((await t.f.steps(id)).get("loop")).toMatchObject({ status: "failed", output: { nodeId: "bad" } });
      expect(t.events).toEqual([START, ...heard.map(() => STEP), "workflow.run.succeeded"]);
      expect(t.messages.slice(1, -1)).toEqual(heard.map((step) => expect.stringContaining(step)));
    }
    // Where nothing takes the group's failure each was told as it failed, and is not told again.
    const t = await failing(["bad", "worse"]);
    await t.f.start(passWith(["bad", "worse"], false));
    await t.heard();
    expect(t.events).toEqual([START, STEP, STEP, "workflow.run.failed"]);
  });

  it("[TC-PDAUTO-581] are told by the next server when the one that ended the pass stopped before it had", async () => {
    const t = await failing(["bad", "worse"]);
    await t.f.service.runManual(ORG, (await t.f.service.create(ORG, OWNER, passWith(["bad", "worse"], true))).id, OWNER, {});
    await stopsBeforeTelling(t);
    for (let minute = 0; minute < 3; minute++) {
      t.f.clock.now += 61_000;
      await t.f.sweep();
      await t.f.settle();
      await t.heard();
    }
    expect(t.events).toEqual([START, STEP, "workflow.run.succeeded"]);
    expect(t.messages[1]).toContain("worse");
  });
});

describe("a failure the run ends before anybody went on from", () => {
  const by = { id: OWNER.id, name: OWNER.name, person: true };

  /** `bad` has failed in a run that stands still since before that, so what goes on from it is not made. */
  async function failedWhilePaused(): Promise<{ t: Told; id: string }> {
    const answer = Promise.withResolvers<void>();
    const run: EngineDependencies["exec"]["run"] = async (_organizationId, _hostId, { command: name }) => {
      await answer.promise;
      return { commandId: "c", exitCode: name === "bad" ? 2 : 0, stdout: "", stderr: "", truncated: false, timedOut: false, code: null, message: "" };
    };
    const t = await told({ exec: { run } });
    t.f.held = true;
    const { id } = await t.f.start(flow([command("bad"), command("mend")], [["start", "bad"], ["bad", "mend", "failure"]]));
    const open = await t.f.run(id);
    await t.f.engine.pause(open, open.revision, by);
    t.f.held = false;
    answer.resolve();
    await t.f.settle();
    expect([...(await t.f.steps(id)).values()].filter((step) => step.nodeId !== "start")).toEqual([expect.objectContaining({ nodeId: "bad", status: "failed" })]);
    return { t, id };
  }

  it("[TC-PDAUTO-591] is told once, also when the server stops right after it wrote the run's end", async () => {
    for (const stops of [false, true]) {
      const { t, id } = await failedWhilePaused();
      const deps = t.f.engine["deps"];
      const { audit } = deps;
      if (stops) deps.audit = (entry) => { if (entry.action === "workflow.run.cancelled") throw new Error("the server went away"); audit(entry); };
      const ended = t.f.engine.cancel(await t.f.run(id), by);
      if (stops) await expect(ended).rejects.toThrow("went away");
      else await ended;
      deps.audit = audit;
      await t.heard();
      expect((await t.f.run(id)).status).toBe("cancelled");
      expect(t.events.filter((event) => event === STEP)).toHaveLength(stops ? 0 : 1);
      t.f.restart();
      t.listen();
      for (let minute = 0; minute < 3; minute++) {
        t.f.clock.now += 61_000;
        await t.f.sweep();
        await t.f.settle();
        await t.heard();
      }
      expect(t.messages.filter((message) => message.includes("bad")), String(stops)).toHaveLength(1);
      expect((await t.f.steps(id)).has("mend")).toBe(false);
    }
  });

  it("[TC-PDAUTO-591] is not told when the end of the run is refused, because a person was looking at an older one", async () => {
    const { t, id } = await failedWhilePaused();
    const run = await t.f.run(id);
    // The run moves on between what `cancel` compares and what it writes.
    await t.f.db.getRepository(WorkflowRun).update({ id }, { revision: run.revision + 1 });
    await expect(t.f.engine.cancel(run, by, run.revision)).rejects.toThrow();
    expect((await t.f.steps(id)).get("bad")?.wakeKind).toBeNull();
    const now = await t.f.run(id);
    await t.f.engine.resume(now, now.revision, by);
    await t.f.settle();
    await t.heard();
    expect(await t.f.run(id)).toMatchObject({ status: "succeeded" });
    expect(t.events).not.toContain(STEP);
  });

  it("[TC-PDAUTO-591] a run whose definition cannot be read any more still ends", async () => {
    const t = await told();
    const { id } = await t.f.start(flow([{ id: "wait", type: "delay", config: { ms: 60_000 } }], [["start", "wait"]]));
    await t.f.db.getRepository(WorkflowRun).update({ id }, { definition: "{}" });
    await t.f.engine.cancel(await t.f.run(id), by);
    expect(await t.f.run(id)).toMatchObject({ status: "cancelled" });
  });
});

describe("a step of a run whose node is not there any more", () => {
  const MINUTE = 60_000;
  const wait = { id: "wait", type: "delay", config: { ms: MINUTE } };
  const long = { id: "long", type: "delay", config: { ms: 60 * MINUTE } };

  /** The run's own definition without the node `id`, as no edit of a run writes it. */
  async function without(t: Awaited<ReturnType<typeof told>>, runId: string, raw: Json, id: string): Promise<void> {
    const { nodes, edges, ...rest } = raw as { nodes: Json[]; edges: Json[] };
    await t.f.db.getRepository(WorkflowRun).update({ id: runId }, { definition: JSON.stringify({ ...rest, nodes: nodes.filter((node) => node.id !== id), edges: edges.filter((edge) => edge.from !== id && edge.to !== id) }) });
    t.f.clock.now += MINUTE;
    await t.f.settle();
    await t.heard();
  }

  it("[TC-PDAUTO-557] fails, and the run fails with it instead of staying open, whatever else is under way", async () => {
    for (const [name, raw] of [
      ["alone", flow([command("first"), wait], [["start", "first"], ["first", "wait"]])],
      ["beside another", flow([wait, long], [["start", "wait"], ["start", "long"]])],
      ["in a repeat group", flow([{ id: "loop", type: "repeat", config: { max: 2 } }, command("body", { group: "loop" }), { ...wait, group: "loop" }], [["start", "loop"], ["body", "wait"]])],
    ] as const) {
      const t = await told();
      const { id } = await t.f.start(raw);
      await without(t, id, raw, "wait");
      expect((await t.f.steps(id)).get("wait"), name).toMatchObject({ status: "failed", code: "NODE_MISSING" });
      expect(await t.f.run(id), name).toMatchObject({ status: "failed", code: "NODE_MISSING", message: expect.stringContaining("wait") });
      if (name === "beside another") expect((await t.f.steps(id)).get("long")).toMatchObject({ status: "cancelled", code: "RUN_ENDED" });
      expect(t.events, name).toEqual([...(name === "beside another" ? [] : [START]), STEP, "workflow.run.failed"]);
    }
  });
});

describe("a step of a clean-up that could not begin", () => {
  const MINUTE = 60_000;
  const wait = { id: "wait", type: "delay", config: { ms: MINUTE } };
  const cleaning = (more: Array<[string, string, string?]> = []): Json =>
    flow([command("bad"), { id: "clean", type: "cleanup.start" }, wait, command("undo"), command("say")], [["start", "bad"], ["clean", "wait"], ["wait", "undo"], ["undo", "say", "failure"], ...more]);

  it("[TC-PDAUTO-548] is announced when the workflow's owner may no longer do it, unless the clean-up goes on from that", async () => {
    let tier: "admin" | null = "admin";
    const t = await told({ authority: { ceilingFor: async () => tier } });
    const run = await t.f.start(cleaning());
    await t.heard();
    expect(t.events).toEqual([START, STEP, "workflow.run.failed"]);
    tier = null;
    t.f.clock.now += MINUTE;
    await t.f.settle();
    await t.heard();
    expect(await t.f.run(run.id)).toMatchObject({ status: "failed", cleanupStatus: "failed" });
    expect((await t.f.steps(run.id)).get("wait")).toMatchObject({ status: "failed", code: "OWNER_AUTHORITY_REDUCED" });
    expect(t.events).toEqual([START, STEP, "workflow.run.failed", STEP]);
    expect(t.messages[3]).toContain("OWNER_AUTHORITY_REDUCED");
    // Each step that could not begin and that another takes over from is no news; the last of them is.
    tier = "admin";
    const on = await told({ authority: { ceilingFor: async () => tier } });
    const other = await on.f.start(cleaning([["wait", "say", "failure"]]));
    tier = null;
    on.f.clock.now += MINUTE;
    await on.f.settle();
    await on.heard();
    expect((await on.f.steps(other.id)).get("say")).toMatchObject({ status: "failed", code: "OWNER_AUTHORITY_REDUCED" });
    expect(on.messages.filter((message) => message.includes("OWNER_AUTHORITY_REDUCED"))).toEqual([expect.stringContaining("say")]);
  });

  it("[TC-PDAUTO-548] is announced when its node is not there any more, once", async () => {
    const t = await told();
    const run = await t.f.start(cleaning());
    const raw = cleaning() as { nodes: Json[]; edges: Json[] };
    const without = { ...raw, nodes: raw.nodes.filter((node) => node.id !== "wait"), edges: [...raw.edges.filter((edge) => edge.from !== "wait" && edge.to !== "wait"), { id: "e9", from: "clean", to: "undo", when: "success" }] };
    await t.f.db.getRepository(WorkflowRun).update({ id: run.id }, { definition: JSON.stringify(without) });
    t.f.clock.now += MINUTE;
    await t.f.settle();
    await t.f.engine.step({ stepId: (await t.f.steps(run.id)).get("wait")!.id });
    await t.heard();
    expect((await t.f.steps(run.id)).get("wait")).toMatchObject({ status: "failed", code: "NODE_MISSING" });
    expect(t.messages.filter((message) => message.includes("NODE_MISSING"))).toHaveLength(1);
  });
});
