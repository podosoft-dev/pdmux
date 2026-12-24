import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import type { EgressRequest } from "../http-connections/http-egress";
import { cleanEngineRuns, flow, ORG, OWNER, type Json } from "./engine-run.fixture";
import { FakeGithub, tracker } from "./issue-flow.fixture";
import { MINUTE, stopOpenFleets } from "./open-session.fixture";
import { aiFleet, type AiFleet } from "./pick-ai.fixture";
import type { EngineDependencies } from "./workflow-engine";
import { Workflow, WorkflowRun, WorkflowStep, WorkflowVersion } from "./workflow.entity";
import { WorkflowsService } from "./workflows.service";

/** How a pick comes to the name of its AI: a template, a label of the issue, and a program other than an earlier pick's. */
setDefaultTimeout(20_000);
afterEach(async () => {
  stopOpenFleets();
  await cleanEngineRuns();
});

const A = "11111111-1111-4111-8111-000000000001";
const B = "11111111-1111-4111-8111-000000000002";
const HOLD = { id: "ask", type: "approval", config: { title: "Hold", options: [{ id: "ok", label: "OK" }] } };
const said = async (at: AiFleet, run: string, id = "pick"): Promise<unknown[]> => {
  const { status, code, output } = await at.step(run, id);
  return [status, code, (output?.ai as { name: string } | undefined)?.name ?? null, ((output?.aiPassed ?? []) as Array<{ name: string; why: string }>).map(({ name, why }) => `${name} ${why}`)];
};
const saved = async (at: AiFleet, nodes: Json[], edges: Array<[string, string, string?]>, extra: Json = {}): Promise<string> => (await at.f.service.create(ORG, OWNER, flow(nodes, edges, extra))).id;

describe("[TC-PDAUTO-818] an ai that is a template", () => {
  const byInput = (at: AiFleet, level: string): Promise<string> => saved(at, [
    { id: "look", type: "session.look", config: { pick: "pick" } },
    { id: "pick", type: "session.pick", config: { want: "shell", ai: "{{ inputs.level }}", aiFrom: ["one", "two"] } }, HOLD,
  ], [["start", "look"], ["look", "pick", "clear"], ["look", "pick", "unclear"], ["look", "pick", "failure"], ["pick", "ask"]], { inputs: [{ key: "level", label: "Level", type: "text", default: level }] });

  it("[TC-PDAUTO-818] takes the one it comes to, and a look before it looks for that one", async () => {
    const at = await aiFleet();
    await at.host(A);
    await at.ai("one");
    await at.ai("two", { program: "codex" });
    const run = await at.start(await byInput(at, "two"));
    expect([(await at.step(run, "look")).status, await said(at, run)]).toEqual(["succeeded", ["succeeded", null, "two", []]]);
  });

  it("[TC-PDAUTO-818] stops at a name that is not among those of the step, although there is an AI of that name", async () => {
    const at = await aiFleet();
    await at.host(A);
    for (const key of ["one", "two", "dear"]) await at.ai(key);
    const run = await at.start(await byInput(at, "dear"));
    for (const id of ["look", "pick"]) expect(await at.step(run, id)).toMatchObject({ status: "failed", code: "AI_NOT_ALLOWED", message: "The step may use one, two, and its ai came to something else: dear" });
    expect([(await at.run(run)).status, await at.slots("")]).toEqual(["failed", []]);
  });
});

describe("[TC-PDAUTO-817] the AI by a label of the issue", () => {
  it("[TC-PDAUTO-817] is the first in the step's order, whatever its case, and ai where none matches", async () => {
    const github = new FakeGithub(() => Date.parse("2026-12-09T00:00:00Z"));
    const at = await aiFleet(undefined, {
      connections: { resolve: async () => tracker("github", true) },
      http: async (request: EgressRequest) => {
        const { status, json } = request.url.pathname.endsWith("/comments") ? { status: 200, json: [] } : github.answer({ method: request.method, path: request.url.pathname, query: request.url.searchParams, body: {} });
        return { status, headers: { "content-type": "application/json" }, body: Buffer.from(JSON.stringify(json)), truncated: false, address: "203.0.113.1" };
      },
    } as unknown as Partial<EngineDependencies>);
    await at.host(A, 3);
    for (const key of ["usual", "top", "low"]) await at.ai(key);
    github.add(1, 0, { labels: ["docs", "HARD"] });
    github.add(2, 0, { labels: ["harder"] });
    const took = async (issue: number): Promise<unknown> => (await said(at, await at.start(await saved(at, [
      { id: "read", type: "issue.get", config: { connection: "github", issue: `acme/app#${issue}` } },
      { id: "pick", type: "session.pick", config: { want: "shell", ai: "usual", aiByLabel: [{ label: "hard", ai: "top" }, { label: "Docs", ai: "low" }], labelsOf: "read" } }, HOLD,
    ], [["start", "read"], ["read", "pick"], ["pick", "ask"]]))))[2];
    expect([await took(1), await took(2)]).toEqual(["top", "usual"]);
  });
});

/** One picks an AI, the other one of another program. */
const review = (at: AiFleet, config: Json = {}, work: Json = { ai: "one" }): Promise<string> => saved(at, [
  { id: "work", type: "session.pick", config: { want: "shell", ...work } },
  { id: "pick", type: "session.pick", config: { want: "shell", ai: "review", aiOtherThan: "work", ...config } }, HOLD,
], [["start", "work"], ["work", "pick"], ["pick", "ask"]]);
const reviewers = async (at: AiFleet, over: Json = {}): Promise<void> => {
  await at.ai("one");
  await at.ai("same", { program: "claude", model: "opus" });
  await at.ai("other", { program: "codex", maxConcurrent: 1 });
  await at.list("review", ["same", "other"], over);
};

describe("[TC-PDAUTO-821] a review by another program", () => {
  it("[TC-PDAUTO-821] passes the AIs of the earlier pick's program, whichever way that one named it", async () => {
    const at = await aiFleet();
    await at.host(A, 4);
    await reviewers(at);
    for (const work of [{ ai: "one" }, { program: "claude", holdAccount: false }]) {
      const run = await at.start(await review(at, {}, work));
      expect((await at.pick(run)).output).toMatchObject({ ai: { name: "other", sameProgram: false } });
      await at.f.engine.cancel(await at.run(run), { id: "owner", name: "Owner" } as never);
      await at.settle();
    }
  });

  it("[TC-PDAUTO-821] waits for another that is busy, also where the same program would do", async () => {
    const at = await aiFleet();
    const host = await at.host(A, 5);
    await reviewers(at, { whenBusy: "next" });
    const first = await at.start(await review(at));
    const second = await at.start(await review(at, { aiSameIfAlone: true }));
    expect(await said(at, second)).toEqual(["waiting", null, null, ["other busy", "same same-program"]]);
    await at.answer(first);
    await at.beat(host);
    expect(await said(at, second)).toEqual(["succeeded", null, "other", []]);
  });
});

describe("[TC-PDAUTO-732] a review when only the same program is left", () => {
  it("[TC-PDAUTO-732] stops, or takes it and says so, as the step is set", async () => {
    const at = await aiFleet();
    await at.host(A, 4);
    await reviewers(at);
    await at.ai("other", { program: "codex" }, { enabled: false });
    const stopped = await at.start(await review(at));
    expect(await said(at, stopped)).toEqual(["failed", "AI_NO_OTHER_PROGRAM", null, ["other disabled", "same same-program"]]);
    const run = await at.start(await review(at, { aiSameIfAlone: true }));
    expect((await at.pick(run)).output).toMatchObject({ ai: { name: "same", sameProgram: true }, aiPassed: [{ name: "other", why: "disabled" }] });
    // It is a session of its own, not the one that did the work.
    expect((await at.pick(run)).output?.sessionKey).not.toBe((await at.step(run, "work")).output?.sessionKey);
  });

  it("[TC-PDAUTO-732] first waits five minutes for a host of another program that is only away", async () => {
    const at = await aiFleet();
    const [a, b] = [await at.host(A, 4), await at.host(B)];
    at.installed.set(A, ["claude"]);
    at.installed.set(B, ["codex"]);
    b.online = false;
    await reviewers(at);
    const run = await at.start(await review(at, { aiSameIfAlone: true }));
    expect(await said(at, run)).toEqual(["waiting", null, null, ["other no-host", "same same-program"]]);
    for (let minute = 0; minute < 6; minute++) await at.beat(a, MINUTE);
    expect((await at.pick(run)).output).toMatchObject({ ai: { name: "same", sameProgram: true } });
  });

  it("[TC-PDAUTO-732] a look before it says what the pick then takes", async () => {
    const at = await aiFleet();
    await at.host(A, 3);
    await reviewers(at);
    await at.ai("other", { program: "codex" }, { enabled: false });
    const looked = async (config: Json): Promise<unknown> => {
      const run = await at.start(await saved(at, [
        { id: "work", type: "session.pick", config: { want: "shell", ai: "one" } }, { id: "look", type: "session.look", config: { pick: "pick" } },
        { id: "pick", type: "session.pick", config: { want: "shell", ai: "review", aiOtherThan: "work", ...config } }, HOLD,
      ], [["start", "work"], ["work", "look"], ["look", "pick", "clear"], ["look", "pick", "unclear"], ["look", "pick", "none"], ["pick", "ask"]]));
      return [((await at.step(run, "look")).output?.hosts as unknown[]).length, (await at.pick(run)).status];
    };
    expect([await looked({}), await looked({ aiSameIfAlone: true })]).toEqual([[0, "failed"], [1, "succeeded"]]);
  });
});

it("[TC-PDAUTO-731] a helper step for which no AI is left is passed over, and its reason stays in the run", async () => {
  const at = await aiFleet();
  await at.host(A);
  await at.ai("one", { program: "claude" }, { enabled: false });
  const run = await at.start(await saved(at, [
    { id: "pick", type: "session.pick", config: { want: "shell", ai: "one" }, onError: "continue" }, HOLD,
  ], [["start", "pick"], ["pick", "ask"]]));
  expect([await said(at, run), (await at.step(run, "ask")).status, (await at.run(run)).status]).toEqual([["failed", "AI_NONE_LEFT", null, ["one disabled"]], "waiting", "running"]);
});

it("[TC-PDAUTO-819] a name nothing has here is saved, and told each time the workflow is read", async () => {
  const at = await aiFleet();
  await at.ai("one");
  const { db } = at.f;
  const repos = { workflows: db.getRepository(Workflow), versions: db.getRepository(WorkflowVersion), runs: db.getRepository(WorkflowRun), steps: db.getRepository(WorkflowStep) };
  const service = new WorkflowsService(repos as never, at.f.engine, () => at.f.clock.now, undefined, undefined, { records: (organizationId) => at.ais.records(organizationId) });
  const definition = (ai: string): Json => flow([{ id: "pick", type: "session.pick", config: { want: "shell", ai } }], [["start", "pick"]]);
  const made = await service.create(ORG, OWNER, definition("lost"));
  expect(made.warnings).toEqual([{ nodeId: "pick", name: "lost", code: "AI_UNKNOWN" }]);
  await at.ai("lost");
  expect(await service.get(ORG, made.id)).not.toHaveProperty("warnings");
  expect((await service.update(ORG, made.id, OWNER, definition("gone"))).warnings).toEqual([{ nodeId: "pick", name: "gone", code: "AI_UNKNOWN" }]);
});
