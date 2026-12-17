import { afterEach, describe, expect, it, spyOn } from "bun:test";

import type { WorkflowInput } from "@pdmux/core";

import { ProductLogger } from "../logging/product-logger";
import { cleanEngineRuns, engineRun, flow, HOST, ORG, OWNER, type EngineRun, type Json } from "./engine-run.fixture";
import { WorkflowRun, WorkflowVersion } from "./workflow.entity";

afterEach(cleanEngineRuns);

const KEY: WorkflowInput = { key: "key", label: "Key", type: "string", default: "" };
const SCHEDULE = { type: "trigger.schedule", config: { cron: "*/5 * * * *" } };
const WEBHOOK = { type: "trigger.webhook" };
const EVENT = { type: "trigger.event", config: { event: "session.waiting" } };

/** The first step reads the input with a pattern, which is what a scheduled workflow with an optional key does. */
const looking = (inputs: Json[], trigger?: Json, extra: Json = {}): Json => flow(
  [
    { id: "keyed", type: "condition", config: { left: "{{ inputs.key }}", op: "matches", right: "^KAN-[0-9]+$" } },
    { id: "one", type: "host.exec", config: { hostId: HOST, command: "one" } },
    { id: "scan", type: "host.exec", config: { hostId: HOST, command: "scan" } },
  ],
  [["start", "keyed"], ["keyed", "one", "true"], ["keyed", "scan", "false"]],
  { inputs, ...(trigger ? { trigger } : {}), ...extra },
);

/** The run read the input as "": it holds it, the condition answered `false`, and the scan ran. */
async function readEmpty(e: EngineRun, runId: string): Promise<void> {
  const run = await e.run(runId);
  expect({ status: run.status, code: run.code, inputs: run.inputs }).toEqual({ status: "succeeded", code: null, inputs: { key: "" } });
  const steps = await e.steps(runId);
  expect(steps.get("keyed")).toMatchObject({ status: "succeeded", branch: "false" });
  expect(e.out.map((sent) => sent.what.command)).toEqual(["scan"]);
}

describe("[TC-PDFLOW-740] an optional input whose default is empty reads as empty text in every start", () => {
  it("[TC-PDFLOW-740] [TC-PDFLOW-745] started by hand, and the pattern answers false instead of failing", async () => {
    const e = await engineRun();
    await readEmpty(e, (await e.start(looking([KEY as unknown as Json]))).id);
  });

  it("[TC-PDFLOW-741] started as a dry run", async () => {
    const e = await engineRun();
    const run = await e.start(looking([KEY as unknown as Json]), {}, { dryRun: true });
    expect(run.dryRun).toBe(true);
    await readEmpty(e, run.id);
  });

  it("[TC-PDFLOW-742] started by its schedule", async () => {
    const e = await engineRun();
    const workflow = await e.service.create(ORG, OWNER, looking([KEY as unknown as Json], SCHEDULE));
    await e.engine.start({ workflowId: workflow.id, scheduled: true });
    await e.settle();
    const [run] = await e.runsOf(workflow.id);
    expect(run?.trigger).toBe("schedule");
    await readEmpty(e, run?.id ?? "");
  });

  it("[TC-PDFLOW-743] started by its webhook", async () => {
    const e = await engineRun();
    const workflow = await e.service.create(ORG, OWNER, looking([KEY as unknown as Json], WEBHOOK, { requireStartApproval: false }));
    const credentials = await e.service.rotateWebhook(ORG, workflow.id, OWNER);
    const token = credentials.url.split("/").pop() ?? "";
    await e.service.receiveWebhook(token, new Headers(), "{}", async () => true);
    await e.settle();
    const [run] = await e.runsOf(workflow.id);
    expect(run?.trigger).toBe("webhook");
    await readEmpty(e, run?.id ?? "");
  });

  it("[TC-PDFLOW-744] started by an event", async () => {
    const e = await engineRun();
    const workflow = await e.service.create(ORG, OWNER, looking([KEY as unknown as Json], EVENT));
    await e.engine.noteNotice({ event: "session.waiting", severity: "warning", dedupeKey: "session.waiting:1", subject: { organizationId: ORG, host: { id: HOST, label: "build-1" }, session: { name: "w1", program: "claude" } } });
    await e.settle();
    const [run] = await e.runsOf(workflow.id);
    expect(run?.trigger).toBe("event");
    await readEmpty(e, run?.id ?? "");
  });

  it("[TC-PDFLOW-746] [TC-PDFLOW-747] one with no default still fails the step that reads it, left out or given as empty", async () => {
    const e = await engineRun();
    for (const given of [{}, { key: "" }]) {
      const run = await e.start(looking([{ key: "key", label: "Key", type: "string" }]), given);
      expect(run).toMatchObject({ status: "failed", inputs: {} });
      expect((await e.steps(run.id)).get("keyed")).toMatchObject({ status: "failed", code: "TEMPLATE_MISSING" });
    }
    expect(e.out).toEqual([]);
  });

  it("[TC-PDFLOW-748] empty text given to one that has a default is what the run holds", async () => {
    const e = await engineRun();
    const run = await e.start(looking([{ ...KEY, default: "KAN-1" }]), { key: "" });
    await readEmpty(e, run.id);
  });

  it("[TC-PDFLOW-749] empty text given to a required one starts nothing", async () => {
    const e = await engineRun();
    const workflow = await e.service.create(ORG, OWNER, looking([{ key: "key", label: "Key", type: "string", required: true }]));
    await expect(e.service.runManual(ORG, workflow.id, OWNER, { key: "" })).rejects.toMatchObject({ code: "WORKFLOW_INVALID", details: { issues: [{ path: "inputs.key", code: "FIELD_REQUIRED" }] } });
    expect(await e.runsOf(workflow.id)).toEqual([]);
  });
});

describe("[TC-PDFLOW-751] [TC-PDFLOW-752] [TC-PDFLOW-753] [TC-PDFLOW-754] an empty input never leaves a command, a folder, a path or an address cut short", () => {
  const session = { id: "pick", type: "session.pick", config: { want: "shell" } };
  const save = (folder: string): Json => ({ type: "issue.get", config: { connection: "tracker", issue: "acme/app#5", session: "pick", save: { folder } } });
  /** Each setting that names one: the step, as it would go out with the empty input in it. */
  const cases: Array<[string, string, Json]> = [
    ["TC-PDFLOW-751", "a command's argument", { type: "host.exec", config: { hostId: HOST, command: "bash", args: ["-c", "rm -rf work/{{ inputs.key }}"] } }],
    ["TC-PDFLOW-751", "an argument with a flag", { type: "host.exec", config: { hostId: HOST, command: "deploy", args: ["--to={{ inputs.key }}"] } }],
    ["TC-PDFLOW-751", "a command line typed into a coding CLI", { type: "agent.prompt", config: { session: "pick", text: "!rm -rf work/{{ inputs.key }}" } }],
    ["TC-PDFLOW-752", "a command's folder", { type: "host.exec", config: { hostId: HOST, command: "make", args: ["clean"], cwd: "~/work/{{ inputs.key }}" } }],
    ["TC-PDFLOW-752", "a command's folder that is the input alone", { type: "host.exec", config: { hostId: HOST, command: "make", args: ["clean"], cwd: "{{ inputs.key }}" } }],
    ["TC-PDFLOW-752", "a coding CLI's folder", { type: "agent.start", config: { session: "pick", program: "claude", cwd: "~/work/{{ inputs.key }}" } }],
    ["TC-PDFLOW-752", "a coding CLI's folder that is the input alone", { type: "agent.start", config: { session: "pick", program: "claude", cwd: "{{ inputs.key }}" } }],
    ["TC-PDFLOW-752", "a judge's folder", { type: "agent.judge", config: { hostId: HOST, prompt: "Ready?", choices: [{ id: "yes", description: "Yes" }, { id: "no", description: "No" }], cwd: "~/work/{{ inputs.key }}" } }],
    ["TC-PDFLOW-753", "a request's path", { type: "http.request", config: { connection: "api", method: "DELETE", path: "/projects/{{ inputs.key }}" } }],
    ["TC-PDFLOW-753", "the middle of a request's path", { type: "http.request", config: { connection: "api", method: "DELETE", path: "/projects/{{ inputs.key }}/items?all=1" } }],
    ["TC-PDFLOW-753", "an issue's key to read", { type: "issue.get", config: { connection: "tracker", issue: "acme/app#{{ inputs.key }}" } }],
    ["TC-PDFLOW-753", "an issue's key to change", { type: "issue.update", config: { connection: "tracker", issue: "acme/app#1{{ inputs.key }}", comment: "Done" } }],
    ["TC-PDFLOW-754", "a part of the folder an issue is saved to", save("notes/{{ inputs.key }}")],
    ["TC-PDFLOW-754", "the whole folder an issue is saved to", save("{{ inputs.key }}")],
    ["TC-PDFLOW-753", "the repository of a claim", { type: "claim.set", config: { session: "pick", repo: "acme/app{{ inputs.key }}", stage: "implement" } }],
    ["TC-PDFLOW-753", "the repository a claim is checked for", { type: "claim.check", config: { session: "pick", repo: "{{ inputs.key }}" } }],
    ["TC-PDFLOW-753", "the repository whose claims are let go", { type: "claim.release", config: { session: "pick", repo: "{{ inputs.key }}" } }],
  ];
  const with_ = (step: Json, input: Json = KEY as unknown as Json): Json => flow([session, { id: "act", ...step }], [["start", "pick"], ["pick", "act"]], { inputs: [input] });

  for (const [tc, name, step] of cases) {
    it(`[${tc}] [TC-PDFLOW-756] ${name}: the step fails, nothing goes out, and a trace says so before`, async () => {
      const e = await engineRun();
      const run = await e.start(with_(step));
      const act = (await e.steps(run.id)).get("act");
      expect({ run: run.status, step: act?.status, code: act?.code, out: e.out }).toEqual({ run: "failed", step: "failed", code: "TEMPLATE_MISSING", out: [] });
      expect(act?.message).toContain("inputs.key is empty");
      const traced = await e.service.trace(ORG, run.workflowId, {}, { hostPaths: true, readKey: false });
      expect(traced.visits.find((visit) => visit.nodeId === "act")).toMatchObject({ status: "failed", code: "TEMPLATE_MISSING", message: act?.message, unfilled: [{ expression: "{{ inputs.key }}", fails: true }] });
      expect(traced.end).toMatchObject({ kind: "failed", nodeId: "act", code: "TEMPLATE_MISSING" });
      // The same step with the input filled in does go out: what stopped it is the empty part and nothing else.
      const filled = await engineRun();
      const ran = await filled.start(with_(step), { key: "7" });
      expect((await filled.steps(ran.id)).get("act")?.code ?? null).not.toBe("TEMPLATE_MISSING");
      if (step.type !== "claim.release" && step.type !== "claim.check") expect(filled.out.length).toBeGreaterThan(0);
    });
  }

  it("[TC-PDFLOW-751] a value an outcome sets for later steps is refused too, whole or in part", async () => {
    for (const set of ["{{ inputs.key }}", "work/{{ inputs.key }}"]) {
      const e = await engineRun();
      const raw = flow(
        [
          { id: "look", type: "host.exec", config: { hostId: HOST, command: "look", outcomes: [{ name: "ready", when: { exit: 0 }, set: { folder: set } }] } },
          { id: "clean", type: "host.exec", config: { hostId: HOST, command: "rm", args: ["-rf", "base/{{ nodes.look.output.values.folder }}"] } },
        ],
        [["start", "look"], ["look", "clean", "ready"]],
        { inputs: [KEY] },
      );
      const run = await e.start(raw);
      expect((await e.steps(run.id)).get("look")).toMatchObject({ status: "failed", code: "TEMPLATE_MISSING" });
      expect(e.out.map((sent) => sent.what.command)).toEqual(["look"]);
    }
  });

  it("[TC-PDFLOW-755] an argument that is the empty input alone goes out as an empty argument", async () => {
    const e = await engineRun();
    const run = await e.start(with_({ type: "host.exec", config: { hostId: HOST, command: "report", args: ["--key", "{{ inputs.key }}", "end"] } }));
    expect(run.status).toBe("succeeded");
    expect(e.out.map((sent) => sent.what)).toEqual([{ hostId: HOST, command: "report", args: ["--key", "", "end"] }]);
  });

  it("[TC-PDFLOW-745] text a person or a model reads takes the empty input", async () => {
    const e = await engineRun();
    const run = await e.start(with_({ type: "issue.update", config: { connection: "tracker", issue: "acme/app#5", comment: "Key: {{ inputs.key }}." } }));
    expect((await e.steps(run.id)).get("act")?.code ?? null).not.toBe("TEMPLATE_MISSING");
    expect(JSON.stringify(e.out)).toContain("Key: .");
  });
});

describe("[TC-PDFLOW-757] a run that failed on the empty default goes on", () => {
  it("[TC-PDFLOW-757] continued from the step that failed, it reads empty text, and the old run keeps what it had", async () => {
    const e = await engineRun();
    // As an older server left it: the definition has the empty default, the run does not have the input.
    const workflow = await e.service.create(ORG, OWNER, looking([KEY as unknown as Json]));
    const old = await e.service.runManual(ORG, workflow.id, OWNER, {});
    await e.db.getRepository(WorkflowRun).update({ id: old.id }, { inputs: {} });
    await e.settle();
    expect((await e.run(old.id)).status).toBe("failed");
    expect((await e.steps(old.id)).get("keyed")).toMatchObject({ status: "failed", code: "TEMPLATE_MISSING" });
    const preview = await e.service.continuePreview(ORG, old.id, OWNER, "keyed");
    expect(preview.runs).toContain("keyed");
    const next = await e.service.continueRun(ORG, old.id, OWNER, { nodeId: "keyed" });
    await e.settle();
    await readEmpty(e, next.id);
    expect((await e.run(old.id)).inputs).toEqual({});
  });
});

describe("[TC-PDFLOW-758] a start nobody fills in a form for", () => {
  it("[TC-PDFLOW-758] a required input whose default is empty is refused when a schedule, a webhook or an event starts the workflow", async () => {
    const e = await engineRun();
    for (const trigger of [SCHEDULE, WEBHOOK, EVENT]) {
      await expect(e.service.create(ORG, OWNER, looking([{ ...KEY, required: true }], trigger))).rejects.toMatchObject({ code: "WORKFLOW_INVALID", details: { issues: [{ code: "INPUT_DEFAULT_REQUIRED" }] } });
    }
    // By hand a person fills it in.
    expect((await e.service.create(ORG, OWNER, looking([{ ...KEY, required: true }]))).id).toBeString();
  });

  it("[TC-PDFLOW-759] a tick or an event the inputs refuse is one warning with the workflow and the inputs' names, never a value", async () => {
    const e = await engineRun();
    const warn = spyOn(ProductLogger.prototype, "warn").mockImplementation(() => undefined);
    try {
      for (const [trigger, fire] of [
        [SCHEDULE, (id: string) => e.engine.start({ workflowId: id, scheduled: true })],
        [EVENT, () => e.engine.noteNotice({ event: "session.waiting", severity: "warning", dedupeKey: `waiting:${Math.random()}`, subject: { organizationId: ORG, host: { id: HOST, label: "build-1" }, session: { name: "w1", program: "claude" } } })],
      ] as Array<[Json, (id: string) => Promise<unknown>]>) {
        warn.mockClear();
        const workflow = await e.service.create(ORG, OWNER, looking([KEY as unknown as Json], trigger));
        // Saved by an older server, which took a required input with an empty default.
        const versions = e.db.getRepository(WorkflowVersion);
        const version = await versions.findOneByOrFail({ workflowId: workflow.id });
        const inputs = [{ ...KEY, required: true }, { key: "branch", label: "Branch", type: "text", required: true, default: "" }, { key: "base", label: "Base", type: "string", default: "s3cret-value" }];
        await versions.update({ id: version.id }, { definition: JSON.stringify({ ...(JSON.parse(version.definition) as Json), inputs }) });
        await fire(workflow.id);
        await e.settle();
        expect(await e.runsOf(workflow.id)).toEqual([]);
        const lines = warn.mock.calls.map(([line]) => String(line)).filter((line) => line.includes(workflow.id));
        // The whole line: the workflow, how it was to start and the names.
        expect(lines).toEqual([`Start refused by its inputs workflow=${workflow.id} trigger=${String(trigger.type).slice("trigger.".length)} inputs=key,branch`]);
        await e.service.remove(ORG, workflow.id, OWNER);
      }
    } finally {
      warn.mockRestore();
    }
  });
});
