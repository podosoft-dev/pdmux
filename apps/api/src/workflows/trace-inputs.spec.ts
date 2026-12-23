import { afterEach, describe, expect, it, spyOn } from "bun:test";

import { parseWorkflow, TRACE_LIMITS, type WorkflowInput } from "@pdmux/core";

import { cleanEngineRuns, engineRun, flow, HOST, ORG, OWNER, type EngineRun, type Json } from "./engine-run.fixture";
import { createPatternEvaluator, type PatternEvaluator, type PatternVerdict } from "./pattern-evaluator";
import { TRACE_PATTERN_LIMITS, traceWithPatterns } from "./trace-patterns";
import { cleanFixtures, fixture, mcpOf, ORG as HTTP_ORG, withKey } from "./workflow-http.fixture";
import type { TraceInput, TraceView } from "./workflows.service";

afterEach(cleanEngineRuns);
afterEach(cleanFixtures);

const READER = { hostPaths: true, readKey: false };
const SCHEDULE = { type: "trigger.schedule", config: { cron: "*/5 * * * *" } };
const KEY: WorkflowInput = { key: "key", label: "Key", type: "string" };

/** A condition on the input, and a command down each way out of it. */
const keyed = (op: string, right: string | undefined, input: WorkflowInput = KEY, extra: Parameters<typeof flow>[2] = {}): Json => flow(
  [
    { id: "keyed", type: "condition", config: { left: "{{ inputs.key }}", op, ...(right === undefined ? {} : { right }) } },
    { id: "one", type: "host.exec", config: { hostId: HOST, command: "one" } },
    { id: "scan", type: "host.exec", config: { hostId: HOST, command: "scan" } },
  ],
  [["start", "keyed"], ["keyed", "one", "true"], ["keyed", "scan", "false"]],
  { inputs: [input], ...extra },
);

/** An evaluator that answers as it is told and counts what it was asked. */
function counted(answer: (pattern: string, subject: string) => PatternVerdict = (pattern, subject) => ({ ok: true, value: new RegExp(pattern).test(subject) })): { patterns: PatternEvaluator; asked: Array<{ key: string; pattern: string; org: string | undefined }> } {
  const asked: Array<{ key: string; pattern: string; org: string | undefined }> = [];
  const test: PatternEvaluator["test"] = async (key, pattern, _flags, subject, org) => {
    asked.push({ key, pattern, org });
    return answer(pattern, subject);
  };
  return { asked, patterns: { test, exec: test, matches: (key, left, right, org) => test(key, right, "", left, org), close: async () => undefined, stats: () => ({ started: 0, ended: 0, alive: 0, waiting: 0 }) } };
}

async function traced(e: EngineRun, raw: Json, input: TraceInput = {}): Promise<{ id: string; trace: TraceView }> {
  const { id } = await e.service.create(ORG, OWNER, raw);
  return { id, trace: await e.service.trace(ORG, id, input, READER) };
}
const visit = (trace: TraceView, nodeId: string): TraceView["visits"][number] | undefined => trace.visits.find((item) => item.nodeId === nodeId);

describe("[TC-PDFLOW-760] a trace says beforehand that a step fails on an input nobody gave", () => {
  it("[TC-PDFLOW-760] {} is the whole of the inputs: the step that reads one with no default fails, and so does the trace", async () => {
    const e = await engineRun();
    for (const [op, right] of [["eq", "KAN-1"], ["matches", "^KAN-"]] as const) {
      const { trace } = await traced(e, keyed(op, right), { inputs: {} });
      expect(visit(trace, "keyed"), op).toMatchObject({ status: "failed", code: "TEMPLATE_MISSING" });
      expect(trace.unfilled, op).toMatchObject([{ nodeId: "keyed", expression: "{{ inputs.key }}", fails: true }]);
      expect(trace.end, op).toMatchObject({ kind: "failed", nodeId: "keyed", code: "TEMPLATE_MISSING" });
    }
  });

  it("[TC-PDFLOW-761] with a failure edge it follows that edge, and still says the step fails", async () => {
    const e = await engineRun();
    const raw = flow(
      [{ id: "keyed", type: "condition", config: { left: "{{ inputs.key }}", op: "eq", right: "a" } }, { id: "caught", type: "host.exec", config: { hostId: HOST, command: "caught" } }],
      [["start", "keyed"], ["keyed", "caught", "failure"]],
      { inputs: [KEY] },
    );
    const { trace } = await traced(e, raw, { inputs: {} });
    expect(trace.followed.nodes).toContain("caught");
    expect(trace.unfilled).toMatchObject([{ nodeId: "keyed", fails: true }]);
    expect(trace.end.kind).toBe("succeeded");
  });

  it("[TC-PDFLOW-762] [TC-PDFLOW-763] a scheduled workflow says so with no inputs given, and notes whose inputs it used", async () => {
    const e = await engineRun();
    const { trace } = await traced(e, keyed("eq", "a", KEY, { trigger: SCHEDULE }));
    expect(trace.end).toMatchObject({ kind: "failed", nodeId: "keyed", code: "TEMPLATE_MISSING" });
    expect(trace.notes).toMatchObject([{ kind: "inputs", code: "INPUTS_FROM_TRIGGER", nodeId: "start" }]);
    // Given inputs are the caller's own, and a workflow with none has nothing to say.
    expect((await traced(e, keyed("eq", "a", KEY, { trigger: SCHEDULE }), { inputs: { key: "a" } })).trace.notes).toEqual([]);
    expect((await traced(e, flow([{ id: "one", type: "host.exec", config: { hostId: HOST, command: "one" } }], [["start", "one"]], { trigger: SCHEDULE }))).trace.notes).toEqual([]);
  });

  it("[TC-PDFLOW-764] one started by hand, with nothing given, is still not known: a person would fill it in", async () => {
    const e = await engineRun();
    const { trace } = await traced(e, keyed("eq", "a"));
    expect(trace.end).toMatchObject({ kind: "cannot-tell", nodeId: "keyed", code: "ANSWER_NEEDED" });
    expect(trace.unfilled).toMatchObject([{ nodeId: "keyed", fails: false }]);
    expect(trace.notes).toEqual([]);
  });

  it("[TC-PDFLOW-765] empty text given for an input with no default fails as the run does, and is not a false branch", async () => {
    const e = await engineRun();
    const { id, trace } = await traced(e, keyed("eq", "a"), { inputs: { key: "" } });
    const run = await e.service.runManual(ORG, id, OWNER, { key: "" });
    await e.settle();
    expect(await e.run(run.id)).toMatchObject({ status: "failed", code: "TEMPLATE_MISSING" });
    expect(trace.end).toMatchObject({ kind: "failed", nodeId: "keyed", code: "TEMPLATE_MISSING" });
  });

  it("[TC-PDFLOW-766] inputs a start would refuse are refused, with the same code and the same reasons", async () => {
    const e = await engineRun();
    const { id } = await e.service.create(ORG, OWNER, keyed("eq", "a", { ...KEY, required: true }));
    const refusal = async (promise: Promise<unknown>): Promise<{ code?: string; statusCode?: number; details?: unknown }> => promise.then(() => ({}), (error: { code: string; statusCode: number; details: unknown }) => ({ code: error.code, statusCode: error.statusCode, details: error.details }));
    for (const inputs of [{ key: "a", nope: 1 }, {}, { key: "" }]) {
      const start = await refusal(e.service.runManual(ORG, id, OWNER, inputs));
      expect(start, JSON.stringify(inputs)).toMatchObject({ code: "WORKFLOW_INVALID", statusCode: 400 });
      expect(await refusal(e.service.trace(ORG, id, { inputs }, READER)), JSON.stringify(inputs)).toEqual(start);
    }
  });
});

describe("[TC-PDFLOW-767] the inputs of a past run", () => {
  const TWO = [{ ...KEY, default: "" }, { key: "old", label: "Old", type: "string", default: "kept" }] as WorkflowInput[];
  const two = (inputs: WorkflowInput[]): Json => ({ ...keyed("eq", "a"), inputs });

  it("[TC-PDFLOW-767] one this version no longer has is left out, not refused", async () => {
    const e = await engineRun();
    const run = await e.start(two(TWO), { key: "a", old: "x" });
    await e.service.update(ORG, run.workflowId, OWNER, two([KEY]));
    expect(visit(await e.service.trace(ORG, run.workflowId, { fromRunId: run.id }, READER), "keyed")).toMatchObject({ source: "computed", branch: "true" });
    // Given ones go over the run's, under the rules of a start.
    expect(visit(await e.service.trace(ORG, run.workflowId, { fromRunId: run.id, inputs: { key: "b" } }, READER), "keyed")).toMatchObject({ source: "computed", branch: "false" });
    await expect(e.service.trace(ORG, run.workflowId, { fromRunId: run.id, inputs: { old: "x" } }, READER)).rejects.toMatchObject({ code: "WORKFLOW_INVALID" });
  });

  it("[TC-PDFLOW-767] the given ones go over the run's, and the run's others stay", async () => {
    const e = await engineRun();
    const run = await e.start(two(TWO), { key: "b", old: "a" });
    // The condition reads the input that was not given: the run's value for it, not its default.
    const definition = JSON.parse(JSON.stringify(two(TWO)).replace("{{ inputs.key }}", "{{ inputs.old }}")) as Json;
    expect(visit(await e.service.trace(ORG, run.workflowId, { definition, fromRunId: run.id, inputs: { key: "c" } }, READER), "keyed")).toMatchObject({ source: "computed", branch: "true" });
  });

  it("[TC-PDFLOW-768] a required one the run did not have is not known; an optional one is absent, as it was for the run", async () => {
    const e = await engineRun();
    const run = await e.start(two([{ ...KEY, default: "a" }]));
    const reads = (key: string, required: boolean): Json => ({ ...keyed("eq", "a"), inputs: [{ ...KEY, default: "a" }, { key: "added", label: "Added", type: "string", ...(required ? { required } : {}) }], nodes: (keyed("eq", "a").nodes as Json[]).map((node) => (node.id === "keyed" ? { ...node, config: { left: `{{ inputs.${key} }}`, op: "eq", right: "a" } } : node)) });
    await e.service.update(ORG, run.workflowId, OWNER, reads("added", true));
    expect((await e.service.trace(ORG, run.workflowId, { fromRunId: run.id }, READER)).unfilled).toMatchObject([{ expression: "{{ inputs.added }}", fails: false }]);
    await e.service.update(ORG, run.workflowId, OWNER, reads("added", false));
    expect((await e.service.trace(ORG, run.workflowId, { fromRunId: run.id }, READER)).unfilled).toMatchObject([{ expression: "{{ inputs.added }}", fails: true }]);
    // A reader who is not given the run's inputs is not told what they were, by a value or by a step that fails for want of one.
    expect((await e.service.trace(ORG, run.workflowId, { fromRunId: run.id }, { hostPaths: false, readKey: true })).unfilled).toMatchObject([{ expression: "{{ inputs.added }}", fails: false }]);
  });
});

describe("[TC-PDFLOW-769] a trace and a run of the same inputs go the same way", () => {
  const CASES: Array<[string, string | undefined, WorkflowInput, Json]> = [
    ["eq", "a", KEY, { key: "a" }],
    ["eq", "a", KEY, {}],
    ["eq", "a", { ...KEY, default: "" }, {}],
    ["ne", "a", { ...KEY, default: "a" }, { key: "" }],
    ["contains", "N-1", KEY, { key: "KAN-1" }],
    ["contains", "N-1", { ...KEY, default: "" }, {}],
    ["exists", undefined, KEY, {}],
    ["exists", undefined, KEY, { key: "x" }],
    ["exists", undefined, { ...KEY, default: "" }, {}],
    ["gt", "3", { ...KEY, type: "number" }, { key: 4 }],
    ["gt", "3", { ...KEY, default: "" }, {}],
    ["matches", "^KAN-[0-9]+$", KEY, { key: "KAN-12" }],
    ["matches", "^KAN-[0-9]+$", KEY, {}],
    ["matches", "^KAN-[0-9]+$", { ...KEY, default: "" }, {}],
  ];
  for (const [op, right, input, inputs] of CASES) {
    it(`[TC-PDFLOW-769] ${op} with default ${JSON.stringify(input.default)} and ${JSON.stringify(inputs)}`, async () => {
      const e = await engineRun();
      const { id, trace } = await traced(e, keyed(op, right, input), { inputs, evaluatePatterns: true });
      const run = await e.service.runManual(ORG, id, OWNER, inputs);
      await e.settle();
      const step = (await e.steps(run.id)).get("keyed");
      const said = visit(trace, "keyed");
      expect({ status: said?.status, branch: said?.branch, code: said?.code }).toEqual({ status: step?.status as "succeeded", branch: step?.branch ?? null, code: step?.code ?? null });
      expect(trace.end.kind).toBe((await e.run(run.id)).status as "succeeded");
    });
  }
});

describe("[TC-PDFLOW-770] a trace works a pattern out only when it is asked to", () => {
  it("[TC-PDFLOW-770] left out or false, no pattern is run and the condition is not known", async () => {
    const { patterns, asked } = counted();
    const e = await engineRun({ patterns });
    const { id, trace } = await traced(e, keyed("matches", "^KAN-"), { inputs: { key: "KAN-1" } });
    for (const one of [trace, await e.service.trace(ORG, id, { inputs: { key: "KAN-1" }, evaluatePatterns: false }, READER)]) expect(one.end).toMatchObject({ kind: "cannot-tell", nodeId: "keyed", code: "PATTERN_NOT_RUN" });
    expect(asked).toEqual([]);
  });

  it("[TC-PDFLOW-771] [TC-PDFLOW-772] asked to, it takes the pattern's branch and goes on; the branch given by hand is not used, and it says so", async () => {
    const e = await engineRun();
    const raw = keyed("matches", "^KAN-");
    const { id, trace } = await traced(e, raw, { inputs: { key: "KAN-1" }, evaluatePatterns: true });
    expect(visit(trace, "keyed")).toMatchObject({ source: "computed", branch: "true", output: { result: true } });
    expect(trace.followed.nodes).toEqual(["start", "keyed", "one"]);
    expect(trace.undecided).toEqual([]);
    expect(trace).not.toHaveProperty("patternsWanted");
    const given = await e.service.trace(ORG, id, { inputs: { key: "KAN-1" }, evaluatePatterns: true, given: [{ nodeId: "keyed", branch: "false" }] }, READER);
    expect(visit(given, "keyed")).toMatchObject({ source: "computed", branch: "true" });
    expect(given.notes).toMatchObject([{ code: "GIVEN_NOT_USED", nodeId: "keyed" }]);
  });

  /** `count` conditions side by side, each with its own pattern and a step behind its match: a choice with nothing behind it is not one a trace waits for. */
  const beside = (count: number): Json => {
    const ids = Array.from({ length: count }, (_, index) => `c${index}`);
    return flow(
      [...ids.map((id) => ({ id, type: "condition", config: { left: "{{ inputs.key }}", op: "matches", right: `^${id}$` } })), { id: "next", type: "host.exec", config: { hostId: HOST, command: "next" } }],
      ids.flatMap((id): Array<[string, string, string?]> => [["start", id], [id, "next", "true"]]),
      { inputs: [KEY] },
    );
  };
  const codes = (trace: TraceView): string[] => trace.undecided.map((item) => item.code);

  it("[TC-PDFLOW-773] after one that takes too long nothing more is run: neither way is taken, and the rest are not known", async () => {
    const { patterns, asked } = counted((pattern) => (pattern === "^c1$" ? { ok: false, code: "PATTERN_TIMEOUT", message: "too long" } : { ok: true, value: false }));
    const e = await engineRun({ patterns });
    const { trace } = await traced(e, beside(4), { inputs: { key: "a" }, evaluatePatterns: true });
    expect(asked.map((ask) => ask.pattern)).toEqual(["^c0$", "^c1$"]);
    expect(visit(trace, "c0")).toMatchObject({ source: "computed", branch: "false" });
    expect(trace.undecided).toEqual([{ nodeId: "c1", pass: 0, code: "PATTERN_TIMEOUT" }, { nodeId: "c2", pass: 0, code: "PATTERN_NOT_RUN" }, { nodeId: "c3", pass: 0, code: "PATTERN_NOT_RUN" }]);
    expect(visit(trace, "c1")).toMatchObject({ branch: null, edges: [] });
    expect(trace.end).toMatchObject({ kind: "cannot-tell", nodeId: "c1", code: "PATTERN_TIMEOUT" });
  });

  it("[TC-PDFLOW-774] it works out twenty patterns and leaves the rest not known", async () => {
    const { patterns, asked } = counted();
    const e = await engineRun({ patterns });
    const { trace } = await traced(e, beside(23), { inputs: { key: "a" }, evaluatePatterns: true });
    expect(TRACE_PATTERN_LIMITS.patterns).toBe(20);
    expect(asked).toHaveLength(20);
    expect(codes(trace)).toEqual(["PATTERN_NOT_RUN", "PATTERN_NOT_RUN", "PATTERN_NOT_RUN"]);
  });

  it("[TC-PDFLOW-774] the answer names the bound of a whole trace, not what the walks before the last one left of it", async () => {
    const parsed = parseWorkflow(keyed("matches", "^KAN-"));
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
    let clock = 0;
    const result = await traceWithPatterns({ definition: parsed.definition, inputs: { key: "KAN-1" } }, async () => ({ ok: true, value: true }), () => (clock += 10));
    expect(result.end.kind).toBe("succeeded");
    expect(result.limits).toEqual({ visits: TRACE_LIMITS.visits, timeMs: TRACE_LIMITS.timeMs });
  });

  it("[TC-PDFLOW-775] a busy server is no answer: neither way is taken", async () => {
    const { patterns, asked } = counted(() => ({ ok: false, code: "PATTERN_BUSY", message: "busy" }));
    const e = await engineRun({ patterns });
    const { trace } = await traced(e, keyed("matches", "^KAN-"), { inputs: { key: "KAN-1" }, evaluatePatterns: true });
    expect(asked).toHaveLength(1);
    expect(visit(trace, "keyed")).toMatchObject({ branch: null, source: "assumed" });
    expect(trace.end).toMatchObject({ kind: "cannot-tell", nodeId: "keyed", code: "PATTERN_BUSY" });
    expect(trace.followed.nodes).toEqual(["start", "keyed"]);
  });

  it("[TC-PDFLOW-776] a trace that used up its patterns leaves the same workflow's runs theirs", async () => {
    // The real evaluator, with a budget of one pattern that takes too long a minute.
    const patterns = createPatternEvaluator({ workflowBudget: 1, orgBudget: 1 });
    try {
      const e = await engineRun({ patterns });
      const { id } = await e.service.create(ORG, OWNER, keyed("matches", "^KAN-"));
      // Seconds, not milliseconds (12 s at 1,000 characters, which is the longest input). `(a+)+$` takes about 250 ms on a fast machine, which is the deadline itself.
      const slow = { definition: keyed("matches", "a*a*a*b"), inputs: { key: `${"a".repeat(900)}!` }, evaluatePatterns: true };
      expect((await e.service.trace(ORG, id, slow, READER)).end.code).toBe("PATTERN_TIMEOUT");
      // Spent: the trace's next pattern is refused without being run.
      expect((await e.service.trace(ORG, id, { inputs: { key: "KAN-1" }, evaluatePatterns: true }, READER)).end.code).toBe("PATTERN_TIMEOUT");
      const run = await e.service.runManual(ORG, id, OWNER, { key: "KAN-1" });
      await e.settle();
      expect((await e.steps(run.id)).get("keyed")).toMatchObject({ status: "succeeded", branch: "true" });
    } finally {
      await patterns.close();
    }
  });
});

describe("[TC-PDFLOW-777] who may have a trace work out patterns", () => {
  const raw = (): Json => keyed("matches", "^KAN-");
  const ask = { inputs: { key: "KAN-1" }, evaluatePatterns: true };

  it("[TC-PDFLOW-777] a read key of the REST API or of MCP is refused, and may still trace without", async () => {
    const f = await fixture();
    const { id } = await f.service.create(HTTP_ORG, OWNER, raw());
    const trace = spyOn(f.service, "trace");
    await expect(mcpOf(f, "read").workflowTrace(id, ask)).rejects.toMatchObject({ code: "TIER_INSUFFICIENT", statusCode: 403 });
    expect(await mcpOf(f, "read").workflowTrace(id, { inputs: ask.inputs })).toMatchObject({ trace: { end: { code: "PATTERN_NOT_RUN" } } });
    withKey(f, "key-1", "reader");
    const identity = { ...(f.state.session.apiKey as Json), tier: "read" };
    f.state.session = { ...f.state.session, session: { ...(f.state.session.session as Json), apiKeyTier: "read" }, apiKey: identity };
    const refused = await f.handle(`/workflows/${id}/trace`, JSON.stringify(ask));
    expect([refused.status, await refused.json()]).toMatchObject([403, { error: { code: "TIER_INSUFFICIENT" } }]);
    expect(trace.mock.calls.at(-1)?.[3]).toMatchObject({ readKey: true });
    expect((await f.handle(`/workflows/${id}/trace`, JSON.stringify({ inputs: ask.inputs }))).status).toBe(200);
  });

  it("[TC-PDFLOW-778] [TC-PDMCP-174] a person signed in who may read the workflow may, over the page's own route, and MCP gives the same answer", async () => {
    const f = await fixture();
    const { id } = await f.service.create(HTTP_ORG, OWNER, raw());
    f.state.session = { user: { id: "reviewer", name: "Reviewer", role: "user" }, session: { activeOrganizationId: HTTP_ORG } };
    const response = await f.handle(`/workflows/${id}/trace`, JSON.stringify(ask));
    expect(response.status).toBe(200);
    const answer = (await response.json()) as { trace: TraceView };
    expect(visit(answer.trace, "keyed")).toMatchObject({ source: "computed", branch: "true" });
    expect(answer.trace).not.toHaveProperty("patternsWanted");
    expect(await mcpOf(f, "admin").workflowTrace(id, ask)).toEqual(answer);
    expect((await f.handle(`/workflows/${id}/trace`, JSON.stringify({ ...ask, evaluatePatterns: "yes" }))).status).toBe(400);
  });
});
