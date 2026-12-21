import { describe, expect, it } from "bun:test";

import { AppException } from "../common/app-exception";
import { refusing, runHarnesses, type RunHarness } from "./agent-run.fixture";
import { engineFlow, HOST } from "./engine.fixture";

/**
 * A host that is removed at the very moment a step starts a job there (`agent.run`, a detached `host.exec`). The removal and the step
 * are two loops, or two servers: each reads and writes what the other does not see yet.
 */
const made = runHarnesses();
const MINUTE = 60_000;
type Json = Record<string, unknown>;
const claude: Json = { id: "work", type: "agent.run", config: { hostId: HOST, prompt: "Do it", timeLimitMinutes: 60 } };
const suite: Json = { id: "work", type: "host.exec", config: { hostId: HOST, command: "suite", detached: true, timeLimitMinutes: 60 } };
const KINDS: Array<[string, Json, Json]> = [
  ["an agent.run", claude, { status: "failed", code: "AGENT_RUN_HOST_REMOVED", message: "The host was removed before Claude started" }],
  ["a detached command", suite, { status: "failed", code: "EXEC_NOT_SENT", message: "The host was removed before the command started" }],
];
const flowOf = (node: Json): Json => engineFlow([node], [["start", "work"]]);
const stepOf = async (h: RunHarness, runId: string) => (await h.steps(runId)).get("work")!;
const places = (h: RunHarness) => h.engine["deps"].slots.ofKind("job");

/** The host's row is gone and its connection closed, as `HostsService.remove` leaves it. Nobody has been told. */
const rowGone = (h: RunHarness): void => {
  const { hosts } = h.engine["deps"];
  hosts.getById = async () => null;
  hosts.getView = async () => { throw new AppException("HOST_NOT_FOUND", "Host not found", 404); };
  h.host.ability = "away";
};
/** All of a removal, in its order: the jobs are told to stop and the host answers, the row goes, the servers are told. */
const remove = async (h: RunHarness): Promise<void> => {
  let left = false;
  const leaving = h.engine.agentRuns.leaving(HOST).finally(() => { left = true; });
  while (!left) {
    for (const state of h.host.outbox.splice(0)) await h.engine.agentRuns.take(HOST, state);
    await Bun.sleep(5);
  }
  await leaving;
  rowGone(h);
  await h.engine.noteHostEvent({ type: "host.removed", hostId: HOST });
};
const harness = async (): Promise<RunHarness> => {
  const h = await made();
  h.engine.agentRuns["deps"].leavingMs = 50;
  return h;
};
/** Runs `then` once, as the step takes its place (before or after that), or right after it wrote its job down. */
const at = (h: RunHarness, moment: (typeof MOMENTS)[number], then: () => Promise<void>): void => {
  const { slots, repos } = h.engine["deps"];
  let ran = false;
  const once = async (): Promise<void> => {
    if (ran) return;
    ran = true;
    await then();
  };
  const claim = slots.claimOne.bind(slots);
  slots.claimOne = async (...asked) => {
    if (moment === "before it has its place") await once();
    const place = await claim(...asked);
    if (moment === "with its place, before its job is written down") await once();
    return place;
  };
  const update = repos.steps.update.bind(repos.steps);
  repos.steps.update = async (where, patch) => {
    const moved = await update(where, patch);
    if (moment === "with its job written down, before it is sent" && typeof (patch as Json).dispatchId === "string") await once();
    return moved;
  };
};
const MOMENTS = ["before it has its place", "with its place, before its job is written down", "with its job written down, before it is sent"] as const;

describe("a host that is removed as a step starts a job there", () => {
  it.each(KINDS.flatMap(([kind, node, end]) => MOMENTS.map((moment) => [kind, moment, node, end] as const)))("[TC-PDAUTO-619] ends %s at once and says why, %s", async (_kind, moment, node, end) => {
    const h = await harness();
    at(h, moment, async () => {
      await remove(h);
      // The place of a step that begins is the step's to give back.
      expect(await places(h)).toHaveLength(moment === "with its place, before its job is written down" ? 1 : 0);
    });
    const { runId } = await h.start(flowOf(node));
    await h.hear();
    expect(await stepOf(h, runId)).toMatchObject({ ...end, attempt: 0 });
    expect((await stepOf(h, runId)).output ?? {}).not.toHaveProperty("job");
    expect((await h.run(runId)).status).toBe("failed");
    expect(h.host.starts).toHaveLength(0);
    expect(await places(h)).toHaveLength(0);
  });

  it.each(KINDS)("[TC-PDAUTO-619] takes no place away under %s that begins: its job is stopped once it is there, and the removal waits for that", async (_kind, node) => {
    const h = await harness();
    h.engine.agentRuns["deps"].leavingMs = 2_000;
    let removed: Promise<void> | null = null;
    at(h, "with its place, before its job is written down", async () => {
      removed = remove(h);
      await Bun.sleep(30);
      // Nothing is said to the host of a job that it does not have yet, and the place is the step's.
      expect(h.host.frames).toEqual([]);
      expect(await places(h)).toHaveLength(1);
    });
    const { runId } = await h.start(flowOf(node));
    await removed;
    await h.hear();
    expect(h.host.frames.map(({ type }) => type)).toEqual(["jobStart", "jobStop"]);
    expect(h.host.running).toBe(0);
    const step = await stepOf(h, runId);
    expect(step).toMatchObject({ status: "failed", code: node === claude ? "AGENT_RUN_HOST_REMOVED" : "EXEC_STOPPED" });
    expect(step.message).toContain("its host was removed");
    expect(await places(h)).toHaveLength(0);
  });

  it.each(KINDS)("[TC-PDAUTO-619] a server that stops as it begins %s leaves neither the step nor its place behind", async (_kind, node) => {
    const h = await harness();
    let again = async (): Promise<void> => undefined;
    at(h, "with its place, before its job is written down", async () => { again = await refusing(h, "UPDATE ON workflow_steps"); });
    await expect(h.start(flowOf(node))).rejects.toThrow("went away");
    await again();
    h.loseQueue();
    expect(await places(h)).toHaveLength(1);
    await remove(h);
    await h.later(6 * MINUTE);
    const [step] = await h.engine["deps"].repos.steps.find({ where: { nodeId: "work" } });
    expect(step).toMatchObject({ status: "failed", code: "HOST_NOT_FOUND" });
    expect(await places(h)).toHaveLength(0);
  });

  it.each(KINDS)("[TC-PDAUTO-619] a removal that no server was told of is found by the sweep, and ends %s", async (_kind, node) => {
    const h = await harness();
    const { runId } = await h.start(flowOf(node));
    await h.hear();
    expect((await stepOf(h, runId)).status).toBe("waiting");
    // Away only: it is waited for, as before.
    h.host.ability = "away";
    await h.later(MINUTE);
    expect((await stepOf(h, runId)).status).toBe("waiting");
    expect(await places(h)).toHaveLength(1);
    rowGone(h);
    await h.later(MINUTE);
    const step = await stepOf(h, runId);
    expect(step).toMatchObject({ status: "needs-attention", code: node === claude ? "JOB_STOP_UNCONFIRMED" : "EXEC_STOP_UNCONFIRMED" });
    expect(step.message).toContain("the host was removed");
    expect(await places(h)).toHaveLength(0);
  });
});
