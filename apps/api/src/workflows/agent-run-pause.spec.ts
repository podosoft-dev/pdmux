import { describe, expect, it } from "bun:test";

import { runFlow, runHarnesses, type RunHarness } from "./agent-run.fixture";
import { HOST, ORG, OWNER } from "./engine.fixture";

const made = runHarnesses();
const MINUTE = 60_000;
const by = { id: OWNER.id, name: OWNER.name };
const work = async (h: RunHarness, runId: string) => (await h.steps(runId)).get("work");
const pause = async (h: RunHarness, runId: string): Promise<void> => { const run = await h.run(runId); await h.engine.pause(run, run.revision, by); await h.hear(); };
const resume = async (h: RunHarness, runId: string): Promise<void> => { const run = await h.run(runId); await h.engine.resume(run, run.revision, by); await h.hear(); };

describe("agent.run starts nothing while it may not", () => {
  it("[TC-PDAUTO-425] a host that comes back in a paused run or a paused organization starts no Claude; after the pause it does", async () => {
    for (const what of ["run", "organization"] as const) {
      const h = await made();
      h.host.ability = "away";
      const { runId } = await h.start(runFlow());
      if (what === "run") await pause(h, runId);
      else h.fleet.paused = true;
      await h.back();
      await h.later(6 * MINUTE);
      expect(h.host.frames, what).toEqual([]);
      expect((await work(h, runId))?.status, what).toBe("waiting");
      h.fleet.paused = false;
      if (what === "run") await resume(h, runId);
      await h.later(6 * MINUTE);
      expect(h.host.starts, what).toHaveLength(1);
    }
  });

  it("[TC-PDAUTO-431] the organization's automation turned on again wakes what waited for its host or its place, not the next look", async () => {
    const h = await made();
    const running = [await h.start(runFlow()), await h.start(runFlow())];
    await h.hear();
    const inLine = await h.start(runFlow());
    expect((await work(h, inLine.runId))?.status).toBe("queued");
    h.host.ability = "away";
    const away = await h.start(runFlow());
    const others = await h.start(runFlow());
    const paused = await h.run(others.runId);
    await h.engine.pause(paused, paused.revision, by);
    h.fleet.paused = true;
    h.host.comeBack();
    for (const { runId } of running) h.host.end((await work(h, runId))?.dispatchId ?? "");
    await h.back();
    expect(h.host.starts).toHaveLength(2);
    h.fleet.paused = false;
    await h.engine.automationResumed("another organization");
    await h.hear();
    expect(h.host.starts).toHaveLength(2);
    await h.engine.automationResumed(ORG);
    await h.hear();
    expect(h.host.starts).toHaveLength(4);
    for (const { runId } of [inLine, away]) expect((await work(h, runId))?.dispatchId).toBeString();
    // Its own pause still holds it.
    expect((await work(h, others.runId))?.dispatchId).toBeNull();
  });

  it("[TC-PDAUTO-425] a busy host that has time again starts no Claude in a paused run", async () => {
    let cpuPct = 99;
    const h = await made(() => ({ resource: { cpuPct, memPct: 20, load1: 0.1 } as never }));
    const { runId } = await h.start(runFlow());
    expect((await work(h, runId))?.output?.heldFor).toBeString();
    await pause(h, runId);
    cpuPct = 5;
    await h.later(6 * MINUTE);
    expect(h.host.frames).toEqual([]);
    await resume(h, runId);
    expect(h.host.starts).toHaveLength(1);
  });

  it("[TC-PDAUTO-425] a place that comes free in a paused run is left for another", async () => {
    const h = await made();
    const runs = [await h.start(runFlow()), await h.start(runFlow()), await h.start(runFlow())];
    await h.hear();
    const third = runs[2]?.runId ?? "";
    await pause(h, third);
    h.host.end(h.jobId());
    await h.hear();
    await h.later(6 * MINUTE);
    expect(h.host.starts).toHaveLength(2);
    await resume(h, third);
    expect(h.host.starts).toHaveLength(3);
  });

  it("[TC-PDAUTO-425] the time paused is not taken from the wait for a host, and what was left of it is", async () => {
    const h = await made();
    h.host.ability = "away";
    const { runId } = await h.start(runFlow());
    await h.later(40 * MINUTE);
    await pause(h, runId);
    await h.later(5 * 60 * MINUTE);
    await resume(h, runId);
    expect((await work(h, runId))?.status).toBe("waiting");
    await h.later(19 * MINUTE);
    expect((await work(h, runId))?.status).toBe("waiting");
    await h.later(2 * MINUTE);
    expect(await work(h, runId)).toMatchObject({ status: "failed", code: "HOST_OFFLINE" });
    expect(h.host.frames).toEqual([]);
  });

  it("[TC-PDAUTO-425] a start the host never had is not sent again in a paused run, gives its place back, and is made anew with its whole time", async () => {
    const h = await made();
    h.host.deaf = true;
    const { runId } = await h.start(runFlow());
    const lost = (await work(h, runId))?.dispatchId;
    await pause(h, runId);
    await h.back();
    expect(h.host.starts).toHaveLength(0);
    expect((await work(h, runId))).toMatchObject({ status: "waiting", dispatchId: null });
    const other = [await h.start(runFlow()), await h.start(runFlow())];
    await h.hear();
    expect(h.host.running).toBe(2);
    for (const { runId: id } of other) h.host.end((await work(h, id))?.dispatchId ?? "");
    await h.hear();
    await h.later(26 * 60 * MINUTE);
    await resume(h, runId);
    const start = h.host.starts.at(-1);
    expect(h.host.starts).toHaveLength(3);
    expect(start?.timeoutMs).toBeWithin(60 * MINUTE - 1_000, 60 * MINUTE + 1);
    expect(start?.jobId).not.toBe(lost ?? "");
    h.host.end(start?.jobId ?? "");
    await h.hear();
    expect((await h.run(runId)).status).toBe("succeeded");
  });

  it("[TC-PDAUTO-425] a job whose host speaks up while the pause is being looked at is not given up", async () => {
    const h = await made();
    h.host.deaf = true;
    const { runId } = await h.start(runFlow());
    await pause(h, runId);
    h.clock.now += 1_000;
    const id = (await work(h, runId))?.dispatchId ?? "";
    await h.engine.agentRuns.take(HOST, h.host.state(id, {}));
    const read = await work(h, runId);
    if (!read) throw new Error("No step");
    h.clock.now += 1_000;
    await h.engine.agentRuns.take(HOST, h.host.state(id, { state: "running" }));
    await h.engine.agentRuns.stand(read);
    expect(await work(h, runId)).toMatchObject({ dispatchId: id, output: { job: { seen: true } } });
  });

  it("[TC-PDAUTO-425] a job that works goes on in a paused run, and its end is heard", async () => {
    const h = await made();
    const { runId } = await h.start(runFlow());
    await h.hear();
    await pause(h, runId);
    h.host.end(h.jobId());
    await h.hear();
    expect((await work(h, runId))?.status).toBe("succeeded");
    expect(h.host.starts).toHaveLength(1);
  });
});

describe("agent.run counts only its wait for the host", () => {
  it("[TC-PDAUTO-428] the time in line for a place is not taken from it", async () => {
    const h = await made();
    const runs = [await h.start(runFlow({ timeLimitMinutes: 240 })), await h.start(runFlow({ timeLimitMinutes: 240 })), await h.start(runFlow({ timeLimitMinutes: 30 }))];
    await h.hear();
    const third = runs[2]?.runId ?? "";
    await h.later(90 * MINUTE);
    h.host.end(h.jobId(), {}, false);
    h.host.ability = "away";
    await h.later(6 * MINUTE);
    expect(await work(h, third)).toMatchObject({ status: "waiting", output: { heldFor: "offline" } });
    await h.later(28 * MINUTE);
    expect((await work(h, third))?.status).toBe("waiting");
    await h.later(6 * MINUTE);
    expect(await work(h, third)).toMatchObject({ status: "failed", code: "HOST_OFFLINE" });
  });

  it("[TC-PDAUTO-428] a host that was waited for before the line is waited for only as long as was left", async () => {
    const h = await made();
    h.host.ability = "away";
    const { runId } = await h.start(runFlow({ timeLimitMinutes: 30 }));
    await h.later(20 * MINUTE);
    h.host.ability = "jobs";
    // Two others take the places before it looks again.
    const others = [await h.start(runFlow({ timeLimitMinutes: 240 })), await h.start(runFlow({ timeLimitMinutes: 240 }))];
    await h.back();
    expect(others).toHaveLength(2);
    const inLine = await work(h, runId);
    expect(inLine).toMatchObject({ status: "queued", wakeKey: `host:${HOST}:job` });
    expect(inLine?.output?.heldFor).toBeUndefined();
    await h.later(60 * MINUTE);
    h.host.ability = "away";
    await h.later(5 * MINUTE);
    expect((await work(h, runId))?.status).toBe("waiting");
    await h.later(6 * MINUTE);
    expect((await work(h, runId))?.status).toBe("waiting");
    await h.later(5 * MINUTE);
    expect(await work(h, runId)).toMatchObject({ status: "failed", code: "HOST_OFFLINE" });
  });

  it("[TC-PDAUTO-425] a host that stays too busy past the limit fails the step, saying so", async () => {
    const h = await made(() => ({ resource: { cpuPct: 99, memPct: 20, load1: 0.1 } as never }));
    const { runId } = await h.start(runFlow({ timeLimitMinutes: 10 }));
    await h.later(9 * MINUTE);
    expect((await work(h, runId))?.status).toBe("waiting");
    await h.later(2 * MINUTE);
    expect(await work(h, runId)).toMatchObject({ status: "failed", code: "HOST_BUSY" });
    expect(h.host.frames).toEqual([]);
  });
});
