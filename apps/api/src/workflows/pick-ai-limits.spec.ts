import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { restAi } from "../automation/ai-rest";
import { cleanEngineRuns, flow, ORG, OWNER, type Json } from "./engine-run.fixture";
import { alive, MINUTE, stopOpenFleets } from "./open-session.fixture";
import { aiFleet, type AiFleet } from "./pick-ai.fixture";

/** What a pick asks of the server while its AI is full, what it gives back when none is left, and an AI whose program asks nothing. */
setDefaultTimeout(20_000);
afterEach(async () => {
  stopOpenFleets();
  await cleanEngineRuns();
});

const HOSTS = [1, 2, 3, 4, 5].map((n) => `11111111-1111-4111-8111-00000000000${n}`);
const [A, B] = HOSTS as [string, string];
const OTHER = "99999999-9999-4999-8999-999999999999";
const said = async (at: AiFleet, run: string, nodeId = "pick"): Promise<unknown[]> => {
  const { status, code, output } = await at.step(run, nodeId);
  return [status, code, (output?.ai as { name: string } | undefined)?.name ?? null, ((output?.aiPassed ?? []) as Array<{ name: string; why: string }>).map(({ name, why }) => `${name} ${why}`)];
};
/** An AI with one place, which somebody else has. */
const full = async (at: AiFleet, key: string, program = "claude"): Promise<string> => {
  const aiId = await at.ai(key, { program, maxConcurrent: 1 });
  await at.f.slots.claimAi({ aiId, max: 1 }, { organizationId: ORG, hostId: A, holderId: OTHER, expiresAt: new Date(at.f.clock.now + 30 * MINUTE) });
  return aiId;
};
/** How often a claim was tried while `work` ran. */
const claims = async (at: AiFleet, work: () => Promise<unknown>): Promise<number> => {
  const { f: { slots }, dispatches } = at;
  const [claim, lease] = [slots.claim.bind(slots), dispatches.lease.bind(dispatches)];
  let tried = 0;
  // A run's turn at the queue is a claim too: only those with an AI are counted.
  slots.claim = async (...args) => {
    if (args[2]) tried++;
    return claim(...args);
  };
  dispatches.lease = async (...args) => {
    tried++;
    return lease(...args);
  };
  await work();
  return tried;
};

describe("[TC-PDAUTO-833] an AI whose places are all taken", () => {
  for (const [how, sessions, config] of [["take", 3, {}], ["open", 0, { open: true, maxPerHost: 5 }]] as const) {
    it(`[TC-PDAUTO-833] (${how}) is asked after once, and no host is tried for it`, async () => {
      const at = await aiFleet();
      for (const id of HOSTS) await at.host(id, sessions);
      await full(at, "one");
      const run = await at.start(await at.flow("one", config));
      const tried = await claims(at, async () => {
        for (let n = 0; n < 5; n++) await at.beat(at.hosts[0]!);
      });
      expect([await said(at, run), tried, at.asked]).toEqual([["waiting", null, null, ["one busy"]], 0, []]);
    });

    it(`[TC-PDAUTO-833] (${how}) whose last place goes in that moment is tried on one host, not on all`, async () => {
      const at = await aiFleet();
      for (const id of HOSTS) await at.host(id, sessions);
      const id = await full(at, "one");
      const beginning = at.f.slots.beginning.bind(at.f.slots);
      at.f.slots.beginning = async (prefix, organizationId) => (prefix === `ai:${id}#` ? [] : beginning(prefix, organizationId));
      const workflow = await at.flow("one", config);
      const tried = await claims(at, async () => expect((await said(at, await at.start(workflow)))[0]).toBe("waiting"));
      expect([tried, at.asked]).toEqual([1, []]);
    });
  }

  it("[TC-PDAUTO-833] every AI switched off while its session is opened leaves no place and no session, five times over", async () => {
    const at = await aiFleet();
    const host = await at.host(A, 0);
    await at.ai("one", { program: "claude", maxConcurrent: 1 });
    const workflow = await at.flow("one", { open: true, maxPerHost: 2 });
    for (let n = 0; n < 5; n++) {
      host.stuck = true;
      const run = await at.start(workflow);
      expect([(await at.slots("opening:")).length, (await at.slots("ai:")).length]).toEqual([1, 1]);
      await at.ai("one", { program: "claude", maxConcurrent: 1 }, { enabled: false });
      await at.beat(host);
      expect([await said(at, run), await at.slots("opening:"), await at.slots("ai:")]).toEqual([["failed", "AI_NONE_LEFT", null, ["one disabled"]], [], []]);
      await at.ai("one", { program: "claude", maxConcurrent: 1 }, { enabled: true });
      host.stuck = false;
      for (let minute = 0; minute < 3; minute++) await at.beat(host, MINUTE).then(() => at.sweep());
      expect([alive(host).length, await at.slots("open")]).toEqual([0, []]);
    }
  });

  it("[TC-PDAUTO-833] a session opened for an AI that may not be used on its host by then is not taken for it", async () => {
    const at = await aiFleet();
    const [host] = [await at.host(A, 0), await at.host(B, 1)];
    at.installed.set(B, []);
    host.stuck = true;
    const aiId = await at.ai("one", { program: "claude" });
    const run = await at.start(await at.flow("one", { open: true, maxPerHost: 2 }));
    expect((await at.pick(run)).output?.opening).toBeDefined();
    // It rests there; the other host is on and may be used, so the AI is not passed over altogether.
    at.installed.set(B, ["claude"]);
    at.hosts[1]!.live[0]!.attached = 1;
    await at.beat(at.hosts[1]!, 100);
    await restAi(at.f.slots, { aiId, organizationId: ORG, hostId: A, runId: OTHER, why: "start-failed" }, at.f.clock.now);
    await at.beat(host);
    expect([(await at.pick(run)).output?.sessionKey, await at.slots("lease:")]).toEqual([undefined, []]);
  });
});

/** A program that a person defined before that was refused: with a model it runs whatever it is told, in its default mode too. */
const SKIPS = { id: "our-cli", label: "Ours", command: "our-cli", modelArgs: ["--dangerously-skip-permissions", "--model", "{}"], effortArgs: [], efforts: [], models: [], acceptEditsArgs: [], bypassArgs: [], processNames: [], listModels: [], readyPattern: "^> ", paste: false };

describe("[TC-PDAUTO-832] an AI whose program asks nothing, in a workflow that does not allow it", () => {
  it("[TC-PDAUTO-832] is passed by the pick, which takes the next", async () => {
    const at = await aiFleet(undefined, {}, [SKIPS]);
    await at.host(A, 2);
    await at.ai("free", { program: "our-cli", model: "big" });
    await at.ai("one");
    await at.list("hard", ["free", "one"]);
    expect(await said(at, await at.start(await at.flow("hard")))).toEqual(["succeeded", null, "one", ["free mode-unsupported"]]);
    expect((await said(at, await at.start(await at.flow("free"))))[1]).toBe("AI_NONE_LEFT");
  });

  it("[TC-PDAUTO-832] is not started either, when its program came to ask nothing after the pick", async () => {
    const defined: Json[] = [{ ...SKIPS, modelArgs: ["--model", "{}"] }];
    const at = await aiFleet(undefined, {}, defined as never);
    const host = await at.host(A);
    // The host is too busy for a start, so the start looks once more.
    host.load1 = 99;
    await at.beat(host);
    await at.ai("free", { program: "our-cli", model: "big" });
    const run = await at.start(await at.flow("free"));
    expect([(await said(at, run))[0], (await at.step(run, "go")).status]).toEqual(["succeeded", "waiting"]);
    defined[0] = SKIPS;
    host.load1 = 0;
    await at.beat(host, MINUTE);
    await at.sweep();
    expect([(await at.step(run, "go")).code, await at.starts()]).toEqual(["BYPASS_NOT_ALLOWED", []]);
  });
});

describe("[TC-PDAUTO-815] a turn that ended in a failure", () => {
  const waited = async (at: AiFleet, profile: string, options: { dryRun?: boolean } = {}): Promise<string> => {
    const { id } = await at.f.service.create(ORG, OWNER, flow([
      { id: "pick", type: "session.pick", config: { want: "shell", ai: "one" } }, { id: "go", type: "agent.start" }, { id: "wait", type: "agent.wait" },
    ], [["start", "pick"], ["pick", "go"], ["go", "wait"]]));
    const run = await at.start(id, options);
    await at.answered();
    Object.assign(at.hosts[0]!.live[0]!, { state: "idle", profile, since: Math.floor(at.f.clock.now / 1000) + 5, ended: "failure" });
    await at.beat(at.hosts[0]!, 6_000);
    return run;
  };

  it("[TC-PDAUTO-815] of another program than the AI's lets it not rest, nor does one that a dry run sees", async () => {
    for (const [profile, options, rests] of [["codex", {}, 0], ["claude", { dryRun: true }, 0], ["claude", {}, 1]] as const) {
      const at = await aiFleet();
      await at.host(A);
      await at.ai("one");
      const run = await waited(at, profile, options);
      expect([profile, options, (await at.step(run, "wait"))?.code ?? null, (await at.slots("ai-rest:")).length]).toEqual([profile, options, "AGENT_TURN_FAILED", rests]);
      stopOpenFleets();
      await cleanEngineRuns();
    }
  });
});
