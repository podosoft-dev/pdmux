import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import type { ExecResult } from "@pdmux/protocol";
import type { WorkflowRunEditInput } from "@pdmux/mcp";

import { cleanEngineRuns, flow, ORG, OWNER, type Json } from "./engine-run.fixture";
import realJudgeResult from "./fixtures/judge-result.json";
import { fleet, hostId, MINUTE, type Fleet } from "./pick-fleet.fixture";
import { mcpOf, type Fixture } from "./workflow-http.fixture";

/** A judge still ahead in a run, changed over between answers written by hand and the hosts of a look: in one request, and the run goes on by it. */

setDefaultTimeout(20_000);
afterEach(cleanEngineRuns);

const [H1, H2] = [hostId(1), hostId(2)];
const HOSTS: Json = { hostId: H1, prompt: "Which host?", choicesFrom: "look" };
const ANSWERS: Json = { hostId: H1, prompt: "Ready?", choices: [{ id: "go", description: "Go" }, { id: "wait", description: "Wait" }] };
type Line = [from: string, to: string, when?: string];

/** A wait that keeps the run at the door, a look, the judge whatever it found, and what `lines` lead to. */
const judged = (config: Json, lines: Line[]): Json => flow(
  [
    { id: "hold", type: "delay", config: { ms: MINUTE } }, { id: "look", type: "session.look", config: { pick: "pick" } }, { id: "decide", type: "agent.judge", config },
    { id: "pick", type: "session.pick", config: { want: "shell" } }, { id: "tell", type: "host.exec", config: { hostId: H2, command: "tell" } },
  ],
  [["start", "hold"], ["hold", "look"], ["look", "decide", "clear"], ["look", "decide", "unclear"], ["look", "decide", "none"], ["pick", "tell"], ...lines] as never,
);
const says = (choice: string): Partial<ExecResult> => ({ stdout: JSON.stringify({ ...realJudgeResult, structured_output: { choice, reason: "because" }, result: JSON.stringify({ choice, reason: "because" }) }) });

async function begun(raw: Json): Promise<{ at: Fleet; runId: string; edit: (config: Json) => Promise<unknown> }> {
  const at = await fleet({ [H1]: ["w1"], [H2]: ["w1"] });
  // A question goes to the CLI on its standard input, which an older agent does not have.
  for (const id of [H1, H2]) at.views[id] = { agentVersion: "0.1.60" };
  const runId = await at.start((await at.f.service.create(ORG, OWNER, raw)).id);
  const gateway = mcpOf({ service: at.f.service } as unknown as Fixture, "admin");
  // ⚠ WHAT A CLIENT HAS ALWAYS SENT: the step's settings, and nothing about its lines.
  const edit = async (config: Json): Promise<unknown> => gateway.workflowRunEdit(runId, { revision: (await at.f.run(runId)).revision, action: "update", nodeId: "decide", node: { config } } as WorkflowRunEditInput);
  return { at, runId, edit };
}
const linesOf = async ({ at, runId }: { at: Fleet; runId: string }): Promise<unknown[]> =>
  (JSON.parse((await at.f.run(runId)).definition ?? "{}") as { edges: Array<{ from: string; to: string; when: string }> }).edges.filter((edge) => edge.from === "decide").map((edge) => [edge.to, edge.when]);
async function goOn({ at, runId }: { at: Fleet; runId: string }): Promise<unknown> {
  at.f.clock.now += MINUTE + 1_000;
  await at.f.settle();
  const steps = await at.f.steps(runId);
  return { run: (await at.f.run(runId)).status, decide: steps.get("decide")?.branch, pick: steps.get("pick")?.status, tell: steps.get("tell")?.status };
}

describe("[TC-PDAUTO-644] a judge ahead in a run that changes over", () => {
  it("[TC-PDAUTO-644] to the hosts of a look: the run goes on by the host it chose", async () => {
    const run = await begun(judged(ANSWERS, [["decide", "pick", "go"], ["decide", "pick", "wait"], ["decide", "pick", "failure"]]));
    await run.edit(HOSTS);
    expect(await linesOf(run)).toEqual([["pick", "decided"], ["pick", "failure"]]);
    run.at.f.answers.set("claude", says(H2));
    expect(await goOn(run)).toEqual({ run: "succeeded", decide: "decided", pick: "succeeded", tell: "succeeded" });
  });

  it.each(["go", "wait"])("[TC-PDAUTO-644] to answers: the run goes on whichever it gives, here %s", async (answer) => {
    const run = await begun(judged(HOSTS, [["decide", "pick", "decided"]]));
    await run.edit(ANSWERS);
    expect(await linesOf(run)).toEqual([["pick", "go"], ["pick", "wait"]]);
    run.at.f.answers.set("claude", says(answer));
    expect(await goOn(run)).toEqual({ run: "succeeded", decide: answer, pick: "succeeded", tell: "succeeded" });
  });

  it("[TC-PDAUTO-644] a line it cannot take with it refuses the edit by name, and the run goes on as it was", async () => {
    const run = await begun(judged(ANSWERS, [["decide", "pick", "go"], ["decide", "tell", "wait"]]));
    const before = await run.at.f.run(run.runId);
    const refusal = (await run.edit(HOSTS).then(() => null, (cause: unknown) => cause)) as { code?: string; message?: string } | null;
    expect(refusal).toMatchObject({ code: "WORKFLOW_INVALID", message: expect.stringMatching(/\(decide to tell on wait\)/) });
    const after = await run.at.f.run(run.runId);
    expect([after.revision, after.definition]).toEqual([before.revision, before.definition]);
    run.at.f.answers.set("claude", says("go"));
    expect(await goOn(run)).toMatchObject({ run: "succeeded", decide: "go" });
  });
});
