import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { parseWorkflow, WORKFLOW_NODE_TYPES, type WorkflowDefinition } from "@pdmux/core";
import type { ExecResult } from "@pdmux/protocol";

import { cleanEngineRuns, flow, ORG, OWNER, type Json } from "./engine-run.fixture";
import realJudgeResult from "./fixtures/judge-result.json";
import { needsInput, onlyLeadsToInput } from "./input-off";
import { fleet, hostId, type Fleet } from "./pick-fleet.fixture";
import type { WorkflowRun, WorkflowStep } from "./workflow.entity";

/** A `session.look` on a server whose automated input is turned off: the pick it leads to would be refused, so it ends there. */

setDefaultTimeout(20_000);
afterEach(cleanEngineRuns);

const [H1, H2] = [hostId(1), hostId(2)];
const look: Json = { id: "look", type: "session.look", config: { pick: "pick" } };
const pick = (prefer?: string, over: Json = {}): Json => ({ id: "pick", type: "session.pick", config: { want: "shell", program: "claude", order: "mostRemaining", ...(prefer ? { prefer } : {}) }, ...over });
const judge: Json = { id: "decide", type: "agent.judge", config: { hostId: H1, prompt: "Which host should the next run take?", choicesFrom: "look" } };
const script = (config: Json = { readOnly: true }): Json => ({ id: "decide", type: "host.exec", config: { hostId: H1, command: "choose", args: ["{{ nodes.look.output.hosts }}"], ...config } });
const tell: Json = { id: "tell", type: "notify", config: { title: "No host has a session" } };
const JUDGED = "{{ nodes.decide.output.hostId }}";
const PRINTED = "{{ nodes.decide.output.stdout }}";
type Edge = [string, string, string?];
/** Every way on from the look leads to the pick; the unclear one by way of `decide`. */
const TO_PICK: Edge[] = [["start", "look"], ["look", "pick", "clear"], ["look", "pick", "none"], ["look", "decide", "unclear"], ["decide", "pick"], ["decide", "pick", "failure"]];

const says: Partial<ExecResult> = { stdout: JSON.stringify({ ...realJudgeResult, structured_output: { choice: H2, reason: "because" }, result: "{}" }) };

/** Two hosts nobody measured, so the look is unclear, on a server whose automated input is as `on` says. */
async function server(on: boolean): Promise<Fleet> {
  const at = await fleet({ [H1]: ["w1"], [H2]: ["w1"] }, { flags: { workflows: async () => true, automation: async () => on } });
  // A question goes to the CLI on its standard input, which an older agent does not have.
  for (const id of [H1, H2]) at.views[id] = { agentVersion: "0.1.60" };
  at.f.answers.set("claude", says);
  at.f.answers.set("choose", { stdout: H2 });
  return at;
}

interface Went { run: WorkflowRun; steps: Map<string, WorkflowStep>; sent: string[] }
async function go(at: Fleet, raw: Json, options: { dryRun?: boolean } = {}): Promise<Went> {
  const runId = await at.start((await at.f.service.create(ORG, OWNER, raw)).id, options);
  return { run: await at.f.run(runId), steps: await at.f.steps(runId), sent: at.f.out.map((one) => (one.kind === "exec" ? String((one.what as { command: string }).command) : one.kind)) };
}

describe("[TC-PDAUTO-642] a look while automated input is off", () => {
  for (const [name, decide, prefer, command] of [["an AI", judge, JUDGED, "claude"], ["a script", script(), PRINTED, "choose"], ["a script that does not say it only reads", script({}), PRINTED, "choose"]] as const) {
    it(`[TC-PDAUTO-642] ends at once with that cause, and ${name} is asked nothing`, async () => {
      const raw = flow([look, decide, pick(prefer)], TO_PICK);
      const on = await go(await server(true), raw);
      expect([on.sent, on.steps.get("pick")?.output?.hostId]).toEqual([[command], H2]);

      for (const dryRun of [false, true]) {
        const { run, steps, sent } = await go(await server(false), raw, { dryRun });
        expect(sent).toEqual([]);
        expect([steps.get("look")?.status, steps.get("look")?.code, steps.get("look")?.output]).toEqual(["failed", "AUTOMATION_DISABLED", null]);
        expect([steps.get("decide"), steps.get("pick")]).toEqual([undefined, undefined]);
        expect([run.status, run.code]).toEqual(["failed", "AUTOMATION_DISABLED"]);
      }
    });
  }

  it("[TC-PDAUTO-642] so does one whose hosts are clear, or that found none", async () => {
    for (const branch of ["clear", "none"]) {
      const { steps, run } = await go(await server(false), flow([{ ...look, config: { pick: "pick", unclearWhen: [] } }, { ...pick(), config: { want: "shell", ...(branch === "none" ? { tags: ["gpu"] } : {}) } }], [["start", "look"], ["look", "pick", branch]]));
      expect([branch, steps.get("look")?.code, run.status]).toEqual([branch, "AUTOMATION_DISABLED", "failed"]);
    }
  });

  it("[TC-PDAUTO-642] goes on where the way it takes does something else with the hosts, or the workflow follows the refusal", async () => {
    const job = { id: "warm", type: "host.exec", config: { hostId: H1, command: "warm-up", args: ["{{ nodes.look.output.hosts }}"] } };
    const elsewhere = await go(await server(false), flow([look, job, pick()], [["start", "look"], ["look", "warm", "unclear"], ["warm", "pick"]]));
    expect([elsewhere.sent, elsewhere.steps.get("look")?.branch, elsewhere.steps.get("pick")?.code]).toEqual([["warm-up"], "unclear", "AUTOMATION_DISABLED"]);

    const followed = await go(await server(false), flow([look, judge, pick(JUDGED), tell], [...TO_PICK, ["pick", "tell", "failure"]]));
    expect([followed.sent, followed.steps.get("pick")?.code, followed.steps.has("tell"), followed.run.status]).toEqual([["claude"], "AUTOMATION_DISABLED", true, "succeeded"]);
  });
});

describe("[TC-PDAUTO-642] which ways on can only fail", () => {
  const lost = (nodes: Json[], edges: Edge[], branch = "unclear", pass = 0): boolean => {
    const parsed = parseWorkflow(flow(nodes, edges));
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
    const definition: WorkflowDefinition = parsed.definition;
    return onlyLeadsToInput(definition, definition.nodes.find((node) => node.id === "look")!, branch, pass);
  };
  const unclear = (to: string): Edge[] => [["start", "look"], ["look", "pick", "clear"], ["look", to, "unclear"]];

  it("[TC-PDAUTO-642] those with nothing but the choice before a refused step", () => {
    expect(lost([look, judge, pick(JUDGED)], TO_PICK)).toBe(true);
    expect(lost([look, { ...judge, onError: "continue" }, pick(JUDGED)], [...unclear("decide"), ["decide", "pick"]])).toBe(true);
    // Where the choice itself fails is not what is asked about: the notice is for that, and not for what the pick says.
    expect(lost([look, judge, pick(JUDGED), tell], [...unclear("decide"), ["decide", "pick", "decided"], ["decide", "tell", "failure"]])).toBe(true);
    // Through a step between, and on both ways of a condition.
    const weigh = { id: "weigh", type: "host.exec", config: { hostId: H1, command: "weigh", args: ["{{ nodes.look.output.hosts }}"] } };
    const told = { ...judge, config: { ...(judge.config as Json), prompt: "{{ nodes.weigh.output.stdout }}" } };
    expect(lost([look, weigh, told, pick(JUDGED)], [...unclear("weigh"), ["weigh", "decide"], ["decide", "pick", "decided"]])).toBe(true);
    const many = { id: "many", type: "condition", config: { left: "{{ nodes.look.output.count }}", op: "gt", right: "3" } };
    expect(lost([look, many, judge, pick(JUDGED)], [...unclear("many"), ["many", "decide", "true"], ["many", "pick", "false"], ["decide", "pick", "decided"]])).toBe(true);
  });

  it("[TC-PDAUTO-642] not one that would have worked", () => {
    const goesOn: Array<[string, Json[], Edge[], string?]> = [
      ["the way taken ends", [look, pick()], [["start", "look"], ["look", "pick", "clear"]], "none"],
      ["it says that there is no host", [look, pick(), tell], [["start", "look"], ["look", "pick", "clear"], ["look", "tell", "none"]], "none"],
      ["a notice beside the pick", [look, pick(), tell], [...unclear("pick"), ["look", "tell", "unclear"]]],
      ["a notice on the way to it", [look, pick(), tell], [...unclear("tell"), ["tell", "pick"]]],
      ["a job of its own", [look, { id: "work", type: "agent.run", config: { hostId: H1, prompt: "Fix it", timeLimitMinutes: 5 } }, pick()], [...unclear("work"), ["work", "pick"]]],
      ["a repeat group with work in it", [look, { id: "loop", type: "repeat", config: { max: 2 } }, { ...tell, group: "loop" }, pick()], [...unclear("loop"), ["loop", "pick"]]],
      ["a person takes over", [look, pick(), { id: "person", type: "handoff", config: { message: "Choose a host" } }], unclear("person")],
      ["one way of a condition ends", [look, { id: "many", type: "condition", config: { left: "{{ nodes.look.output.count }}", op: "gt", right: "3" } }, pick()], [...unclear("many"), ["many", "pick", "true"]]],
      ["an answer that leads nowhere", [look, { id: "ready", type: "agent.judge", config: { hostId: H1, prompt: "Ready?", choices: [{ id: "yes", description: "It is" }, { id: "no", description: "It is not" }] } }, pick()], [...unclear("ready"), ["ready", "pick", "yes"]]],
      ["the refusal is followed", [look, judge, pick(JUDGED), tell], [...TO_PICK, ["pick", "tell", "failure"]]],
      ["the refusal is passed over", [look, judge, pick(JUDGED, { onError: "continue" })], TO_PICK],
    ];
    expect(goesOn.filter(([, nodes, edges, branch]) => lost(nodes, edges, branch)).map(([why]) => why)).toEqual([]);
  });

  it("[TC-PDAUTO-642] in a repeat group the failure may be the group's to follow", () => {
    const inside = [{ id: "loop", type: "repeat", config: { max: 2 } }, { ...look, group: "loop" }, { ...pick(), group: "loop" }];
    const edges: Edge[] = [["start", "loop"], ["look", "pick"]];
    expect(lost(inside, edges, "clear", 1)).toBe(true);
    expect(lost([...inside, tell], [...edges, ["loop", "tell", "failure"]], "clear", 1)).toBe(false);
    // Another pass is asked for, which the last one cannot have.
    const again: Edge[] = [...edges, ["pick", "loop", "failure"]];
    expect([lost(inside, again, "clear", 1), lost(inside, again, "clear", 2)]).toEqual([false, true]);
  });

  it("[TC-PDAUTO-642] every kind of step is refused or goes on as before", () => {
    const refused = Object.keys(WORKFLOW_NODE_TYPES).filter(needsInput).sort();
    expect(refused).toEqual(["agent.answer", "agent.prompt", "agent.start", "agent.stop", "agent.task", "agent.wait", "session.pick", "session.screen"]);
  });
});
