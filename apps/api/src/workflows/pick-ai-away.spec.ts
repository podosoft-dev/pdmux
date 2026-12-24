import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { cleanEngineRuns, ORG } from "./engine-run.fixture";
import { MINUTE, stopOpenFleets } from "./open-session.fixture";
import { aiFleet, type AiFleet } from "./pick-ai.fixture";

/** `whenNone: stop` and hosts that are only away, as all of them are when a server has just started again. */
setDefaultTimeout(20_000);
afterEach(async () => {
  stopOpenFleets();
  await cleanEngineRuns();
});

const A = "11111111-1111-4111-8111-000000000001";
const B = "11111111-1111-4111-8111-000000000002";
const state = async (at: AiFleet, run: string): Promise<unknown[]> => {
  const { status, code, output } = await at.pick(run);
  return [status, code, (output?.ai as { name: string } | undefined)?.name ?? (output?.aiPassed as Array<{ name: string; why: string }>).map(({ name, why }) => `${name} ${why}`)];
};

describe("[TC-PDAUTO-730] hosts that are only away", () => {
  it("[TC-PDAUTO-730] are waited for, and the pick goes on when one is back", async () => {
    const at = await aiFleet();
    const host = await at.host(A);
    host.online = false;
    await at.ai("one");
    const run = await at.start(await at.flow("one"));
    expect(await state(at, run)).toEqual(["waiting", null, ["one no-host"]]);
    host.online = true;
    await at.beat(host, MINUTE);
    expect(await state(at, run)).toEqual(["succeeded", null, "one"]);
  });

  it("[TC-PDAUTO-730] are waited for five minutes from when the pick began, not from the last look", async () => {
    const at = await aiFleet();
    const host = await at.host(A);
    host.online = false;
    await at.ai("one");
    const run = await at.start(await at.flow("one"));
    const began = at.f.clock.now;
    while (at.f.clock.now + MINUTE < began + 5 * MINUTE) {
      await at.sweep();
      expect((await at.pick(run)).status).toBe("waiting");
    }
    for (let minute = 0; minute < 3; minute++) await at.sweep();
    expect(await at.pick(run)).toMatchObject({ status: "failed", code: "AI_NONE_LEFT", message: "No AI can be used. one: no host that is on has its program" });
    expect([(await at.run(run)).status, await at.slots("")]).toEqual(["failed", []]);
  });

  it("[TC-PDAUTO-730] are waited for beside one that is used up, and an AI that can be used is taken at once", async () => {
    const at = await aiFleet();
    const [a, b] = [await at.host(A), await at.host(B)];
    await at.ai("one");
    await at.ai("two", { program: "codex" });
    await at.list("hard", ["one", "two"]);
    await at.left(a, { claude: 1, codex: 50 });
    b.online = false;
    expect(await state(at, await at.start(await at.flow("one")))).toEqual(["waiting", null, ["one used-up"]]);
    expect(await state(at, await at.start(await at.flow("hard")))).toEqual(["succeeded", null, "two"]);
  });

  it("[TC-PDAUTO-730] do not keep a run for an AI that is off, used up there or not installed there", async () => {
    const at = await aiFleet();
    const host = await at.host(A);
    at.installed.set(A, ["claude", "gemini"]);
    await at.left(host, { claude: 2 });
    host.online = false;
    await at.ai("spent", { program: "claude" });
    await at.ai("missing", { program: "codex" });
    await at.ai("off", { program: "gemini" }, { enabled: false });
    for (const [name, why] of [["spent", "no-host"], ["missing", "no-host"], ["off", "disabled"]] as const) {
      expect(await state(at, await at.start(await at.flow(name)))).toEqual(["failed", "AI_NONE_LEFT", [`${name} ${why}`]]);
    }
    expect((await at.ais.records(ORG)).length).toBe(3);
  });
});
