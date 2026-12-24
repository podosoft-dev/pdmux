import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import type { AiCliNotReady } from "../ai-cli-installs/ai-cli-readiness";
import { restAi } from "../automation/ai-rest";
import { cleanEngineRuns, flow, ORG, OWNER, type Json } from "./engine-run.fixture";
import { alive, MINUTE, stopOpenFleets } from "./open-session.fixture";
import { aiFleet, type AiFleet } from "./pick-ai.fixture";

/** A pick that names an AI, on hosts where the version of its program is set: it is not there yet, or nobody signed it in. */
setDefaultTimeout(20_000);
afterEach(async () => {
  stopOpenFleets();
  await cleanEngineRuns();
});

const A = "11111111-1111-4111-8111-000000000001";
const B = "11111111-1111-4111-8111-000000000002";

interface CliFleet extends AiFleet {
  /** What the program `programId` is on a host; null: ready. An install leaves it out of what the host has, and its end puts it there. */
  stands(id: string, programId: string, is: AiCliNotReady | null): void;
}

/** Hosts A and B with a shell each, `one` for Claude Code, `two` for Codex, and `hard`, a list of both. */
async function fleet(list: Json = {}, shells = 1): Promise<CliFleet> {
  const notReady = new Map<string, AiCliNotReady>();
  const at = await aiFleet(undefined, {
    aiClisNotReady: async (_organizationId, programId, hostIds) => new Map(hostIds.flatMap((id): [string, AiCliNotReady][] => {
      const is = notReady.get(`${id} ${programId}`);
      return is ? [[id, is]] : [];
    })),
  });
  for (const id of [A, B]) {
    at.installed.set(id, ["claude", "codex"]);
    await at.host(id, shells);
  }
  await at.ai("one", { program: "claude" });
  await at.ai("two", { program: "codex" });
  await at.list("hard", ["one", "two"], list);
  return {
    ...at,
    stands(id, programId, is) {
      const others = at.installed.get(id)!.filter((one) => one !== programId);
      at.installed.set(id, is === "program-installing" ? others : [...others, programId]);
      if (is) notReady.set(`${id} ${programId}`, is);
      else notReady.delete(`${id} ${programId}`);
    },
  };
}
const passed = (output: Json | null): string[] => ((output?.aiPassed ?? []) as Array<{ name: string; why: string }>).map(({ name, why }) => `${name} ${why}`);
const state = async (at: AiFleet, run: string): Promise<unknown[]> => {
  const { status, code, output } = await at.pick(run);
  return [status, code, (output?.ai as { name: string } | undefined)?.name ?? null, passed(output)];
};
const changed = async (at: AiFleet, hostId: string): Promise<void> => {
  await at.f.engine.noteHostEvent({ type: "host.ai-clis-changed", hostId });
  await at.settle();
};

describe("an AI whose program is being installed", () => {
  it("[TC-PDAUTO-825] is waited for as long as the step may take, also where the list stops with none left, and is then used", async () => {
    const at = await fleet();
    for (const id of [A, B]) at.stands(id, "claude", "program-installing");
    const run = await at.start(await at.flow("one"));
    expect(await state(at, run)).toEqual(["waiting", null, null, ["one installing"]]);
    expect((await at.pick(run)).output).toMatchObject({ skipped: [{ hostId: A, reason: "program-installing" }, { hostId: B, reason: "program-installing" }] });
    // Longer than a host that is only away is waited for.
    for (let minute = 0; minute < 8; minute++) await at.sweep();
    expect((await at.pick(run)).status).toBe("waiting");
    at.stands(B, "claude", null);
    await changed(at, B);
    expect([await state(at, run), (await at.pick(run)).output?.hostId]).toEqual([["succeeded", null, "one", []], B]);
  });

  it("[TC-PDAUTO-825] is not waited for past the step's own time", async () => {
    const at = await fleet();
    for (const id of [A, B]) at.stands(id, "claude", "program-installing");
    const run = await at.start(await at.flow("one"));
    for (let minute = 0; minute < 32; minute++) await at.sweep();
    expect(await at.pick(run)).toMatchObject({ status: "failed", code: "AI_NONE_LEFT", message: "No AI can be used. one: its program is still being installed" });
  });

  it("[TC-PDAUTO-825] is not waited for once the install failed for good", async () => {
    const at = await fleet();
    for (const id of [A, B]) at.stands(id, "claude", "program-installing");
    const run = await at.start(await at.flow("one"));
    expect((await at.pick(run)).status).toBe("waiting");
    // No host has the program, and none is on its way there any more.
    for (const id of [A, B]) {
      at.stands(id, "claude", null);
      at.installed.set(id, ["codex"]);
    }
    await changed(at, A);
    expect(await state(at, run)).toEqual(["failed", "AI_NONE_LEFT", null, ["one no-host"]]);
  });

  it("[TC-PDAUTO-825] gives way to a later AI that can be used, and is waited for beside one that cannot", async () => {
    const at = await fleet();
    for (const id of [A, B]) at.stands(id, "claude", "program-installing");
    expect(await state(at, await at.start(await at.flow("hard")))).toEqual(["succeeded", null, "two", ["one installing"]]);
    await at.ai("two", { program: "codex" }, { enabled: false });
    expect(await state(at, await at.start(await at.flow("hard")))).toEqual(["waiting", null, null, ["one installing", "two disabled"]]);
  });

  it("[TC-PDAUTO-825] is waited for beside a host where it is used up, but not for a host where it rests", async () => {
    const at = await fleet();
    at.stands(A, "claude", "program-installing");
    await at.left(at.hosts[1]!, { claude: 1 });
    expect(await state(at, await at.start(await at.flow("one")))).toEqual(["waiting", null, null, ["one used-up"]]);
    const { id } = (await at.ais.records(ORG)).find(({ key }) => key === "one")!;
    await restAi(at.f.slots, { aiId: id, organizationId: ORG, hostId: A, runId: B, why: "start-failed" }, at.f.clock.now);
    expect((await state(at, await at.start(await at.flow("one"))))[0]).toBe("failed");
  });

  it("[TC-PDAUTO-825] on a host that is away too counts as one that is away: for five minutes", async () => {
    const at = await fleet();
    at.stands(A, "claude", "program-installing");
    at.installed.set(B, []);
    at.hosts[0]!.online = false;
    const run = await at.start(await at.flow("one"));
    expect(await state(at, run)).toEqual(["waiting", null, null, ["one no-host"]]);
    for (let minute = 0; minute < 6; minute++) await at.sweep();
    expect((await at.pick(run)).status).toBe("failed");
  });
});

describe("an AI whose program nobody signed in", () => {
  it("[TC-PDAUTO-825] is not used on that host, and is on another", async () => {
    const at = await fleet();
    at.stands(A, "claude", "program-signed-out");
    const run = await at.start(await at.flow("one"));
    expect(await at.pick(run)).toMatchObject({ status: "succeeded", output: { hostId: B, ai: { name: "one" }, aiPassed: [], skipped: [{ hostId: A, reason: "program-signed-out" }] } });
  });

  for (const whenBusy of ["wait", "next"]) {
    it(`[TC-PDAUTO-825] on every host gives way to the next AI of the list (${whenBusy}), which says why`, async () => {
      const at = await fleet({ whenBusy });
      for (const id of [A, B]) at.stands(id, "claude", "program-signed-out");
      expect(await state(at, await at.start(await at.flow("hard")))).toEqual(["succeeded", null, "two", ["one signed-out"]]);
    });
  }

  it("[TC-PDAUTO-825] ends the step when none is left, or waits as the list says and goes on once it is signed in", async () => {
    const at = await fleet({ whenNone: "wait" });
    for (const id of [A, B]) for (const program of ["claude", "codex"]) at.stands(id, program, "program-signed-out");
    expect(await at.pick(await at.start(await at.flow("one")))).toMatchObject({ status: "failed", code: "AI_NONE_LEFT", message: "No AI can be used. one: nobody signed its program in" });
    const run = await at.start(await at.flow("hard"));
    expect(await state(at, run)).toEqual(["waiting", null, null, ["one signed-out", "two signed-out"]]);
    at.stands(B, "codex", null);
    await changed(at, B);
    expect(await state(at, run)).toEqual(["succeeded", null, "two", ["one signed-out"]]);
  });

  it("[TC-PDAUTO-825] is not called busy where the workflow has no room on the host either", async () => {
    const at = await fleet({}, 3);
    at.hosts[1]!.online = false;
    const workflow = await at.flow("hard", { maxPerHost: 1 });
    expect((await state(at, await at.start(workflow)))[2]).toBe("one");
    at.stands(A, "claude", "program-signed-out");
    expect(await state(at, await at.start(workflow))).toEqual(["waiting", null, null, ["one signed-out", "two busy"]]);
  });

  it("[TC-PDAUTO-825] does not get the session that was opened for it meanwhile", async () => {
    const at = await fleet({}, 0);
    const host = at.hosts[0]!;
    at.installed.set(B, []);
    host.stuck = true;
    const run = await at.start(await at.flow("one", { open: true, maxPerHost: 2 }));
    expect((await at.pick(run)).output?.opening).toBeDefined();
    at.stands(A, "claude", "program-signed-out");
    await at.beat(host);
    expect([await state(at, run), await at.slots("ai:"), await at.starts()]).toEqual([["failed", "AI_NONE_LEFT", null, ["one signed-out"]], [], []]);
    host.stuck = false;
    await at.beat(host, MINUTE);
    await at.sweep();
    expect(alive(host)).toEqual([]);
  });
});

describe("a session.look before such a pick", () => {
  it("[TC-PDAUTO-825] finds what the pick then takes, and nothing where the pick waits or ends", async () => {
    const at = await fleet({}, 9);
    const looks = async (pick: Json): Promise<unknown[]> => {
      const { id } = await at.f.service.create(ORG, OWNER, flow([
        { id: "work", type: "session.pick", config: { want: "shell", ai: "two" } }, { id: "look", type: "session.look", config: { pick: "pick" } },
        { id: "pick", type: "session.pick", config: { want: "shell", ...pick } }, { id: "ask", type: "approval", config: { title: "Hold", options: [{ id: "ok", label: "OK" }] } },
      ], [["start", "work"], ["work", "look"], ...["clear", "unclear", "none"].map((when): [string, string, string] => ["look", "pick", when]), ["pick", "ask"]]));
      const run = await at.start(id);
      const { branch, output } = await at.step(run, "look");
      const [status, , ai] = await state(at, run);
      return [branch === "none" ? "none" : "some", (output?.hosts as Array<{ hostId: string }>).map(({ hostId }) => hostId), status, ai, (await at.pick(run)).output?.hostId ?? null];
    };
    at.stands(A, "claude", "program-signed-out");
    expect(await looks({ ai: "one" })).toEqual(["some", [B], "succeeded", "one", B]);
    at.stands(B, "claude", "program-installing");
    expect(await looks({ ai: "one" })).toEqual(["none", [], "waiting", null, null]);
    expect((await looks({ ai: "hard" })).slice(2, 4)).toEqual(["succeeded", "two"]);
    // Only `two` is left, of the program that did the work: while `one` is still to come, neither takes it.
    expect(await looks({ ai: "hard", aiOtherThan: "work", aiSameIfAlone: true })).toEqual(["none", [], "waiting", null, null]);
    at.stands(B, "claude", "program-signed-out");
    expect(await looks({ ai: "one" })).toEqual(["none", [], "failed", null, null]);
    expect((await looks({ ai: "hard", aiOtherThan: "work", aiSameIfAlone: true })).slice(0, 4)).toMatchObject(["some", expect.anything(), "succeeded", "two"]);
  });
});
