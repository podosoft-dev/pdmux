import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { cleanEngineRuns, flow, ORG, OWNER } from "./engine-run.fixture";
import { alive, live, MINUTE, stopOpenFleets } from "./open-session.fixture";
import { aiFleet, type AiFleet } from "./pick-ai.fixture";

/** `session.pick` with `ai`: which AI a run gets, and what the start after it does with that one. */
setDefaultTimeout(20_000);
afterEach(async () => {
  stopOpenFleets();
  await cleanEngineRuns();
});

const A = "11111111-1111-4111-8111-000000000001";
const B = "11111111-1111-4111-8111-000000000002";
const passed = async (at: AiFleet, runId: string): Promise<unknown> => ((await at.pick(runId)).output?.aiPassed as Array<{ name: string; why: string }>).map(({ name, why }) => `${name} ${why}`);

describe("[TC-PDAUTO-820] a start that names no program", () => {
  it("[TC-PDAUTO-820] starts the AI the pick chose, with its model and effort", async () => {
    const at = await aiFleet();
    await at.host(A);
    await at.ai("top", { program: "codex", model: "gpt-next", effort: "high" });
    await at.list("hard", ["top"]);
    const run = await at.start(await at.flow("hard", {}, { permissionMode: "acceptEdits", cwd: "/srv" }));
    expect((await at.pick(run)).output).toMatchObject({ ai: { name: "top", list: "hard", label: "TOP", program: "codex", model: "gpt-next", effort: "high", revision: 1, sameProgram: false, usage: "unknown" }, aiPassed: [] });
    expect((await at.starts()).map(({ request }) => request)).toMatchObject([{ program: "codex", model: "gpt-next", effort: "high", permissionMode: "acceptEdits", cwd: "/srv" }]);
    await at.answered();
    expect(await at.step(run, "go")).toMatchObject({ status: "succeeded", output: { program: "codex", model: "gpt-next" } });
  });

  it("[TC-PDAUTO-820] sends no model or effort the AI leaves out, and one with a program of its own starts that", async () => {
    const at = await aiFleet();
    await at.host(A, 2);
    await at.ai("top", { program: "codex" });
    await at.start(await at.flow("top"));
    await at.start(await at.flow("top", {}, { program: "claude", model: "opus" }));
    const [plain, own] = (await at.starts()).map(({ request }) => request);
    expect(plain).toMatchObject({ program: "codex" });
    expect(Object.keys(plain!)).not.toContain("model");
    expect(Object.keys(plain!)).not.toContain("effort");
    expect(own).toMatchObject({ program: "claude", model: "opus" });
  });
});

describe("[TC-PDAUTO-728] an AI that is off or gone", () => {
  it("[TC-PDAUTO-728] is passed for the next, with the reason", async () => {
    const at = await aiFleet();
    await at.host(A, 2);
    for (const [key, program] of [["one", "claude"], ["two", "codex"], ["three", "gemini"]] as const) await at.ai(key, { program });
    await at.list("hard", ["one", "two", "three"]);
    await at.ai("one", { program: "claude" }, { enabled: false });
    const workflow = await at.flow("hard");
    const first = await at.start(workflow);
    expect([(await at.pick(first)).output?.ai, await passed(at, first)]).toEqual([expect.objectContaining({ name: "two" }), ["one disabled"]]);
    await at.ais.remove(ORG, "two", "owner", true);
    const second = await at.start(workflow);
    // The first run goes on with the one it has.
    await at.answered();
    expect((await at.step(first, "go")).status).toBe("succeeded");
    expect([(await at.pick(second)).output?.ai, await passed(at, second)]).toEqual([expect.objectContaining({ name: "three" }), ["one disabled"]]);
  });

  it("[TC-PDAUTO-728] is passed where no host that is on has its program, or its program lacks the start's permission mode", async () => {
    const at = await aiFleet();
    await at.host(A);
    at.installed.set(A, ["claude", "opencode"]);
    await at.ai("one", { program: "codex" });
    await at.ai("two", { program: "opencode" });
    await at.ai("three", { program: "claude" });
    await at.list("hard", ["one", "two", "three"]);
    const run = await at.start(await at.flow("hard", {}, { permissionMode: "acceptEdits" }));
    expect([(await at.pick(run)).output?.ai, await passed(at, run)]).toEqual([expect.objectContaining({ name: "three" }), ["one no-host", "two mode-unsupported"]]);
  });
});

/** An agent looks for the programs it has a profile of: what a person defined is in no host's list. */
describe("[TC-PDAUTO-810] an AI of a program that a person defined", () => {
  const spec = { id: "our-cli", label: "Ours", command: "our-cli", modelArgs: [], effortArgs: [], efforts: [], models: [], acceptEditsArgs: [], bypassArgs: [], processNames: [], listModels: [], readyPattern: "^> ", paste: false };
  it("[TC-PDAUTO-810] is used on a host that lists only the programs its agent knows, and so is a pick that names the program", async () => {
    const at = await aiFleet(undefined, {}, [spec]);
    await at.host(A, 2);
    at.installed.set(A, ["codex"]);
    await at.ai("ours", { program: "our-cli" });
    await at.ai("top", { program: "claude" });
    await at.list("hard", ["top", "ours"]);
    const run = await at.start(await at.flow("hard"));
    expect([(await at.pick(run)).output?.ai, await passed(at, run)]).toEqual([expect.objectContaining({ name: "ours", program: "our-cli" }), ["top no-host"]]);
    const named = await at.start(await at.save({ open: false, maxPerHost: undefined, program: "our-cli" }));
    expect((await at.pick(named)).status).toBe("succeeded");
  });
});

describe("[TC-PDAUTO-730] no AI is left", () => {
  it("[TC-PDAUTO-730] the run ends with each reason, holds nothing, and starts no other", async () => {
    const at = await aiFleet();
    const host = await at.host(A);
    await at.ai("one", { program: "claude" }, { enabled: false });
    await at.ai("two", { program: "codex" });
    await at.ai("other", { program: "gemini" });
    await at.list("hard", ["one", "two"]);
    await at.left(host, { codex: 3 });
    const run = await at.start(await at.flow("hard"));
    expect(await at.pick(run)).toMatchObject({ status: "failed", code: "AI_NONE_LEFT", message: "No AI can be used. one: switched off. two: used up", output: { skipped: [{ hostId: A, reason: "used-up" }] } });
    expect([(await at.run(run)).status, await passed(at, run), await at.starts(), await at.slots("")]).toEqual(["failed", ["one disabled", "two used-up"], [], []]);
  });

  it("[TC-PDAUTO-730] with whenNone wait it waits, takes one that comes back, and says why when its time is up", async () => {
    const at = await aiFleet();
    const host = await at.host(A, 2);
    await at.ai("one", { program: "claude" }, { enabled: false });
    await at.list("hard", ["one"], { whenNone: "wait" });
    const workflow = await at.flow("hard");
    const [run, late] = [await at.start(workflow), await at.start(workflow)];
    expect([(await at.pick(run)).status, await passed(at, run)]).toEqual(["waiting", ["one disabled"]]);
    await at.f.db.query(`UPDATE workflow_steps SET "createdAt" = '2000-01-01', "startedAt" = '2000-01-01', "deadlineAt" = '2000-01-01' WHERE "runId" = '${late}' AND "nodeId" = 'pick'`);
    await at.sweep();
    expect(await at.pick(late)).toMatchObject({ status: "failed", code: "AI_NONE_LEFT", message: "No AI can be used. one: switched off" });
    await at.ai("one", { program: "claude" }, { enabled: true });
    await at.beat(host);
    expect(await at.pick(run)).toMatchObject({ status: "succeeded", output: { ai: { name: "one" }, aiPassed: [] } });
  });

  it("[TC-PDAUTO-730] a list of none and a name nothing has end the run too, and another scope's AI is a name nothing has", async () => {
    const at = await aiFleet();
    await at.host(A);
    await at.list("none", []);
    await at.ais.create("org-2", { key: "theirs", kind: "ai", label: "x", spec: { program: "claude" } }, "x");
    const ends = [];
    for (const name of ["none", "gone", "theirs"]) ends.push((await at.pick(await at.start(await at.flow(name)))).code);
    expect(ends).toEqual(["AI_NONE_LEFT", "AI_UNKNOWN", "AI_UNKNOWN"]);
  });

  it("[TC-PDAUTO-730] one whose sessions are all taken is waited for, although the list says stop", async () => {
    const at = await aiFleet();
    const host = await at.host(A, 0);
    await at.ai("one");
    await at.list("hard", ["one"]);
    const run = await at.start(await at.flow("hard"));
    expect([(await at.pick(run)).status, await passed(at, run)]).toEqual(["waiting", ["one busy"]]);
    host.live.push(live("w9"));
    await at.beat(host);
    expect((await at.pick(run)).output?.ai).toMatchObject({ name: "one" });
  });
});

describe("[TC-PDAUTO-810] what the accounts have left", () => {
  it("[TC-PDAUTO-810] a host with too little is passed, then the AI; and what was left is written down", async () => {
    const at = await aiFleet();
    const [a, b] = [await at.host(A, 3), await at.host(B, 1)];
    await at.ai("one", { program: "claude" });
    await at.ai("two", { program: "codex" });
    await at.list("hard", ["one", "two"], { minLeftPct: 10 });
    await at.left(a, { claude: 10, codex: 90 });
    await at.left(b, { claude: 11 });
    const workflow = await at.flow("hard");
    expect((await at.pick(await at.start(workflow))).output).toMatchObject({ hostId: B, ai: { name: "one", usage: "known", leftPct: 11 }, skipped: [{ hostId: A, reason: "used-up" }] });
    await at.left(b, { claude: 2 });
    const next = await at.start(workflow);
    expect((await at.pick(next)).output).toMatchObject({ hostId: A, ai: { name: "two", usage: "known", leftPct: 90 } });
    expect(await passed(at, next)).toEqual(["one used-up"]);
  });

  it("[TC-PDAUTO-810] one nobody measured is used, and that is said instead of a number", async () => {
    const at = await aiFleet();
    await at.host(A);
    await at.ai("one");
    const { ai } = (await at.pick(await at.start(await at.flow("one")))).output as { ai: Record<string, unknown> };
    expect(ai).toMatchObject({ usage: "unknown" });
    expect(ai).not.toHaveProperty("leftPct");
  });
});

it("[TC-PDAUTO-810] a session.look before the pick finds what the pick then takes", async () => {
  const at = await aiFleet();
  const [a, b] = [await at.host(A, 1), await at.host(B, 1)];
  at.installed.set(B, ["codex"]);
  await at.ai("one", { program: "claude" });
  await at.ai("two", { program: "codex" });
  await at.list("hard", ["one", "two"]);
  await at.left(b, { codex: 50 });
  const looks = async (left: number) => {
    await at.left(a, { claude: left, codex: 1 });
    const { id } = await at.f.service.create(ORG, OWNER, flow([
      { id: "look", type: "session.look", config: { pick: "pick" } }, { id: "pick", type: "session.pick", config: { want: "shell", ai: "hard" } }, { id: "go", type: "agent.start" },
    ], [["start", "look"], ["look", "pick", "clear"], ["look", "pick", "unclear"], ["pick", "go"]]));
    const run = await at.start(id);
    return [((await at.step(run, "look")).output?.hosts as Array<{ hostId: string }>).map(({ hostId }) => hostId), (await at.pick(run)).output?.hostId];
  };
  expect([await looks(80), await looks(2)]).toEqual([[[A], A], [[B], B]]);
});

describe("[TC-PDAUTO-813] an AI switched off after it was chosen", () => {
  for (const [how, why] of [["switched off", "disabled"], ["deleted", "deleted"]] as const) {
    it(`[TC-PDAUTO-813] and before it was started, ${how}: it is not started, and the opened session goes back`, async () => {
      const at = await aiFleet();
      const host = await at.host(A, 0);
      await at.ai("one");
      const workflow = await at.flow("one", { open: true, maxPerHost: 1 });
      // The host is too busy for a start, so the run stands between the two steps.
      host.onReport = () => { host.load1 = 99; };
      const run = await at.start(workflow);
      await at.beat(host);
      expect([(await at.pick(run)).output?.opened, (await at.step(run, "go")).status, alive(host).length]).toEqual([true, "waiting", 1]);
      if (why === "deleted") await at.ais.remove(ORG, "one", "owner", true);
      else await at.ai("one", { program: "claude" }, { enabled: false });
      host.onReport = null;
      host.load1 = 0.1;
      await at.beat(host, MINUTE);
      await at.sweep();
      expect(await at.step(run, "go")).toMatchObject({ status: "failed", code: "AI_NONE_LEFT", output: { aiPassed: [{ name: "one", why }] } });
      expect((await at.step(run, "go")).message).toContain(`one: ${how}`);
      await at.beat(host, MINUTE);
      await at.sweep();
      expect([alive(host).length, await at.remembered()]).toEqual([0, 0]);
      expect([(await at.run(run)).status, await at.starts(), await at.slots("lease:"), await at.slots("ai:")]).toEqual(["failed", [], [], []]);
    });
  }
});

describe("[TC-PDAUTO-814] settings changed while a run is under way", () => {
  it("[TC-PDAUTO-814] it ends with what it chose, and its retry and its continue inherit that", async () => {
    const at = await aiFleet();
    const host = await at.host(A);
    host.load1 = 99;
    await at.beat(host);
    await at.ai("one", { program: "claude", model: "opus" });
    const run = await at.start(await at.flow("one"));
    expect([(await at.step(run, "go")).output, await at.starts()]).toEqual([{ heldFor: expect.any(String) }, []]);
    await at.ai("one", { program: "codex", model: "gpt-next" });
    host.load1 = 0.1;
    await at.beat(host, MINUTE);
    await at.sweep();
    await at.answered("LAUNCH_FAILED");
    expect((await at.step(run, "go")).status).toBe("failed");
    const { revision } = await at.run(run);
    await at.f.service.retryStep(ORG, run, (await at.step(run, "go")).id, OWNER, revision);
    await at.settle();
    await at.answered("LAUNCH_FAILED");
    const next = await at.f.service.continueRun(ORG, run, OWNER, { nodeId: "go", confirm: true });
    await at.settle();
    await at.answered();
    expect((await at.starts()).map(({ request }) => [request?.program, request?.model])).toEqual(Array(3).fill(["claude", "opus"]));
    expect((await at.pick(next.id)).output?.ai).toMatchObject({ program: "claude", revision: 1 });
    expect((await at.step(next.id, "go")).status).toBe("succeeded");
  });
});

describe("[TC-PDAUTO-735] definitions that name their program", () => {
  it("[TC-PDAUTO-735] never ask for the scope's AIs, and write nothing new", async () => {
    const at = await aiFleet();
    const host = await at.host(A);
    await at.left(host, { claude: 1 });
    // Asked, it would throw.
    at.ais.records = () => { throw new Error("asked"); };
    const { id } = await at.f.service.create(ORG, OWNER, flow([
      { id: "pick", type: "session.pick", config: { want: "shell", program: "claude" } }, { id: "go", type: "agent.start", config: { program: "claude", model: "opus" } },
    ], [["start", "pick"], ["pick", "go"]]));
    const run = await at.start(id);
    const { output } = await at.pick(run);
    expect(Object.keys(output!).filter((key) => key.startsWith("ai"))).toEqual([]);
    await at.answered();
    expect((await at.step(run, "go")).status).toBe("succeeded");
    expect(await at.slots("ai")).toEqual([]);
  });
});
