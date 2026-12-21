import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import type { ExecResult } from "@pdmux/protocol";

import { cleanEngineRuns, flow, ORG, OWNER, type Json } from "./engine-run.fixture";
import realJudgeResult from "./fixtures/judge-result.json";
import { fleet, hostId, type Fleet } from "./pick-fleet.fixture";
import { cleanTeamFixtures, teamFixture, type TeamFixture } from "./team-workflow.fixture";
import { Workflow, WorkflowRun, WorkflowStep, WorkflowVersion } from "./workflow.entity";

/**
 * What a member reads of a run through a team share when an AI that was asked about the owner's hosts failed in words of its own: that
 * it failed, where and how, at every address, and not what it said. The runs are the real engine's, read over the real routes.
 */

setDefaultTimeout(20_000);
afterEach(cleanEngineRuns);
afterEach(cleanTeamFixtures);

const [MACHINE_1, MACHINE_2] = [hostId(71), hostId(72)];
const WORDS = "No room on secret-machine-1";
const SECRET = new RegExp(`secret|${MACHINE_1}|${MACHINE_2}`);
const FAILS: Partial<ExecResult> = { exitCode: 1, stdout: JSON.stringify({ ...realJudgeResult, is_error: true, structured_output: undefined, result: WORDS }) };
const PAUSES = { pauseOn: ["failed"] };

const judge = (config: Json, over: Json = {}): Json => ({ id: "decide", type: "agent.judge", config: { hostId: MACHINE_1, prompt: "Which one?", ...config }, ...over });
const work: Json = { id: "work", type: "host.exec", config: { hostId: MACHINE_1, command: "work", args: [] } };
const look: Json = { id: "look", type: "session.look", config: { pick: "pick" } };
const pick: Json = { id: "pick", type: "session.pick", config: { want: "shell", prefer: "{{ nodes.decide.output.hostId }}" } };
const cleanup: Json[] = [{ id: "clean", type: "cleanup.start", config: { when: "both" } }, { ...work, id: "undo" }];
/** Its judge is asked about hosts, and what it ends with ends the run: `over` is the judge's, `extra` the workflow's. */
const aboutHosts = (over: Json = {}, extra: Json = PAUSES): Json => flow([look, judge({ choicesFrom: "look" }, over), pick, work, ...cleanup], [["start", "look"], ["look", "decide"], ["look", "decide", "unclear"], ["decide", "pick"], ["pick", "work"], ["clean", "undo"]], extra);
/** Its judge has choices that its author wrote. */
const ofItsAuthor = flow([judge({ choices: [{ id: "yes", description: "Yes" }, { id: "no", description: "No" }] }), work], [["start", "decide"], ["decide", "work"]], PAUSES);

async function machines(names = [MACHINE_1, MACHINE_2]): Promise<Fleet> {
  const at = await fleet(Object.fromEntries(names.map((id) => [id, ["w1"]])));
  for (const [index, id] of names.entries()) at.views[id] = { label: `secret-machine-${index + 1}`, agentVersion: "0.1.60" };
  return at;
}

async function ran(at: Fleet, raw: Json): Promise<{ workflowId: string; runId: string }> {
  const { id: workflowId } = await at.f.service.create(ORG, OWNER, raw);
  return { workflowId, runId: await at.start(workflowId) };
}

/** Everything the engine wrote, behind the routes and shared with a team; `member` reads it. */
async function shared(at: Fleet, workflowId: string): Promise<TeamFixture> {
  const team = await teamFixture();
  for (const entity of [Workflow, WorkflowVersion, WorkflowRun, WorkflowStep]) {
    for (const row of await at.f.db.getRepository<Workflow | WorkflowVersion | WorkflowRun | WorkflowStep>(entity).find()) await team.db.getRepository(entity).insert(row as never);
  }
  await team.share(workflowId, "view");
  team.as("member");
  return team;
}

interface Told { list: Json; page: Json; runs: Json; run: Json }
/** What each address that tells of the run answers. */
async function told(team: TeamFixture, workflowId: string, runId: string): Promise<Told> {
  const at = async (path: string): Promise<Json> => {
    const response = await team.request("GET", path);
    expect([path, response.status]).toEqual([path, 200]);
    return (await response.json()) as Json;
  };
  return { list: await at("/workflows"), page: (await at(`/workflows/${workflowId}`)).workflow as Json, runs: await at(`/workflows/runs?workflowId=${workflowId}`), run: await at(`/workflows/runs/${runId}`) };
}
const entry = ({ list }: Told): Json => (list.workflows as Json[])[0]!;
const failed = ({ runs }: Told): Json => (runs.runs as Json[])[0]!;

describe("[TC-PDAUTO-633] a run whose judge was asked about hosts and failed in its own words, through a team share", () => {
  it("[TC-PDAUTO-633] is said to have failed, at which step and how, and not what was said", async () => {
    const at = await machines();
    at.f.answers.set("claude", FAILS);
    const { workflowId, runId } = await ran(at, aboutHosts());
    const team = await shared(at, workflowId);
    const through = await told(team, workflowId, runId);
    for (const [name, answer] of Object.entries(through)) expect([name, SECRET.exec(JSON.stringify(answer))?.[0]]).toEqual([name, undefined]);
    expect(failed(through)).toMatchObject({ id: runId, status: "failed", code: "JUDGE_FAILED", message: null });
    for (const { paused } of [entry(through), through.page]) expect(paused).toEqual({ at: expect.any(String), runId, reason: "decide: What it said is not shown through a team share (JUDGE_FAILED)" });

    team.as("owner");
    const own = await told(team, workflowId, runId);
    for (const [name, answer] of Object.entries(own)) expect([name, JSON.stringify(answer).includes(WORDS)]).toEqual([name, true]);
  });

  it("[TC-PDAUTO-633] nor in a run that continues it", async () => {
    const at = await machines();
    at.f.answers.set("claude", FAILS).set("work", { exitCode: 2 });
    const { workflowId, runId } = await ran(at, aboutHosts({ onError: "continue" }, {}));
    const { id } = await at.f.service.continueRun(ORG, runId, OWNER, { nodeId: "pick", confirm: true });
    await at.f.settle();
    expect((await at.f.steps(id)).get("decide")).toMatchObject({ carriedFromRunId: runId, message: expect.stringContaining(WORDS) });
    const through = await told(await shared(at, workflowId), workflowId, id);
    for (const [name, answer] of Object.entries(through)) expect([name, SECRET.exec(JSON.stringify(answer))?.[0]]).toEqual([name, undefined]);
    // This one ended by its command, whose sentence is the server's own.
    expect(failed(through)).toMatchObject({ code: "EXIT_NONZERO", message: expect.stringContaining("work: ") });
  });

  it("[TC-PDAUTO-633] nor once the run is gone and only the workflow it switched off still says why", async () => {
    const at = await machines();
    at.f.answers.set("claude", FAILS);
    const { workflowId, runId } = await ran(at, aboutHosts());
    const other = await ran(at, ofItsAuthor);
    const team = await shared(at, workflowId);
    await team.share(other.workflowId, "view");
    await team.db.getRepository(WorkflowStep).clear();
    await team.db.getRepository(WorkflowRun).clear();
    const paused = async (id: string): Promise<unknown> => ((await (await team.request("GET", `/workflows/${id}`)).json()) as { workflow: Json }).workflow.paused;
    expect(await paused(workflowId)).toEqual({ at: expect.any(String), runId, reason: "What it said is not shown through a team share" });
    expect(await paused(other.workflowId)).toMatchObject({ reason: expect.stringContaining(WORDS) });
  });

  it("[TC-PDAUTO-633] and one whose judge had choices of its author's is told as before", async () => {
    const at = await machines();
    at.f.answers.set("claude", FAILS);
    const { workflowId, runId } = await ran(at, ofItsAuthor);
    const through = await told(await shared(at, workflowId), workflowId, runId);
    for (const [name, answer] of Object.entries(through)) expect([name, JSON.stringify(answer).includes(WORDS)]).toEqual([name, true]);
  });

  it("[TC-PDAUTO-633] does not say whether the judge was asked, which is to say whether there was one host", async () => {
    for (const names of [[MACHINE_1], [MACHINE_1, MACHINE_2]]) {
      const at = await machines(names);
      const answer = { choice: MACHINE_1, reason: "It is idle" };
      at.f.answers.set("claude", { stdout: JSON.stringify({ ...realJudgeResult, structured_output: answer, result: JSON.stringify(answer) }) });
      const { workflowId, runId } = await ran(at, aboutHosts());
      expect((await at.f.steps(runId)).get("decide")?.output?.asked).toBe(names.length > 1);
      const { run } = (await told(await shared(at, workflowId), workflowId, runId)).run as { run: { steps: Array<{ nodeId: string; output: Json }> } };
      expect(Object.keys(run.steps.find((step) => step.nodeId === "decide")!.output).sort()).toEqual(["costUsd", "durationMs"]);
    }
  });
});
