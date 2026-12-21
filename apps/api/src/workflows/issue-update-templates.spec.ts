import { afterAll, afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";

import { WorkflowVersion } from "./workflow.entity";
import { closeHarnesses, definition, dropSchema, issueHarness, MIN, ORG, OWNER, type IssueHarness, type Json, type Sent } from "./issue-flow.fixture";

/** `issue.update` with templates as labels and status: what is sent, and that a value which is none sends nothing at all. */

setDefaultTimeout(20_000);
afterEach(closeHarnesses);
afterAll(dropSchema);

const KEY = "acme/app#1";
const PATH = "/repos/acme/app/issues/1";

/** GitHub's label calls answer with the issue's labels, and one that is not there with 404 `Label does not exist`. */
function withLabels(h: IssueHarness): void {
  const rest = h.github.answer.bind(h.github);
  h.github.answer = (sent: Sent) => {
    const issue = h.github.issues.find((each) => each.key === KEY);
    if (!issue || !sent.path.startsWith(`${PATH}/labels`)) return rest(sent);
    const has = issue.labels ?? [];
    if (sent.method === "POST") issue.labels = [...new Set([...has, ...(sent.body.labels as string[])])];
    else {
      const label = decodeURIComponent(sent.path.slice(`${PATH}/labels/`.length));
      if (!has.includes(label)) return { status: 404, json: { message: "Label does not exist" } };
      issue.labels = has.filter((each) => each !== label);
    }
    return { status: 200, json: (issue.labels ?? []).map((name) => ({ name })) };
  };
}

const inputs = (values: Record<string, string>): Json => ({ inputs: Object.entries(values).map(([key, value]) => ({ key, label: key, type: "string", default: value })) });
const flow = (update: Json, values: Record<string, string>, connection = "github"): Json =>
  definition([{ id: "up", type: "issue.update", config: { connection, issue: connection === "github" ? KEY : "OPS-1", ...update } }], [["start", "up"]], inputs(values));

interface Ended {
  status: string | undefined;
  code: string | null | undefined;
  message: string;
  output: Json;
  /** Everything that was sent to the tracker, reads too. */
  sent: string[];
}

async function run(h: IssueHarness, document: Json, options: { dryRun?: boolean; kind?: "github" | "jira" } = {}): Promise<Ended> {
  const to = h[options.kind ?? "github"];
  const before = to.sent.length;
  const id = await h.start((await h.service.create(ORG, OWNER, document)).id, options.dryRun ? { dryRun: true } : {});
  const step = await h.step(id, "up");
  return {
    status: step?.status, code: step?.code, message: step?.message ?? "", output: (step?.output ?? {}) as Json,
    sent: to.sent.slice(before).map((each) => `${each.method} ${each.path} ${JSON.stringify(each.body)}`),
  };
}

async function bench(labels: string[] = []): Promise<IssueHarness> {
  const h = await issueHarness();
  withLabels(h);
  h.github.add(1, h.clock.now - 60 * MIN, { labels });
  h.jira.add(1, h.clock.now - 60 * MIN);
  return h;
}

describe("[TC-PDAUTO-651] templates in the labels and the status of issue.update", () => {
  it("[TC-PDAUTO-651] sends what they come to, one label each, whatever the value holds", async () => {
    const h = await bench(["old team", "kept"]);
    const update = { addLabels: ["team-{{ inputs.team }}", "plain"], removeLabels: ["old {{ inputs.what }}"], status: "{{ inputs.end }}" };
    const ended = await run(h, flow(update, { team: "café 🗂", what: "team", end: "closed:not_planned" }));
    expect(ended).toMatchObject({ status: "succeeded", output: { added: ["team-café 🗂", "plain"], removed: ["old team"], status: { to: "closed:not_planned" } } });
    expect(ended.sent).toEqual([
      `POST ${PATH}/labels {"labels":["team-café 🗂","plain"]}`,
      `DELETE ${PATH}/labels/old%20team {}`,
      `PATCH ${PATH} {"state":"closed","state_reason":"not_planned"}`,
    ]);
    expect(h.github.issues[0]?.labels).toEqual(["kept", "team-café 🗂", "plain"]);
  });

  it("[TC-PDAUTO-651] puts a status back to what the find before it read, without a condition", async () => {
    const h = await bench();
    const nodes = [
      { id: "find", type: "issue.find", config: { connection: "github", project: "acme/app" } },
      { id: "up", type: "issue.update", config: { connection: "github", issue: "{{ nodes.find.output.key }}", status: "{{ nodes.find.output.state }}" } },
    ];
    const ended = await run(h, definition(nodes, [["start", "find"], ["find", "up", "found"]]));
    expect(ended).toMatchObject({ status: "succeeded", output: { status: { to: "open" } } });
    expect(ended.sent.at(-1)).toBe(`PATCH ${PATH} {"state":"open"}`);
  });

  const refused: Array<[string, Json, Record<string, string>, string]> = [
    ["a label that is a blank", { addLabels: ["ok", "{{ inputs.x }}"] }, { x: "   " }, "ISSUE_LABEL_INVALID"],
    ["a label with a blank part", { removeLabels: ["team-{{ inputs.x }}-next"] }, { x: " " }, "ISSUE_LABEL_INVALID"],
    ["a label with a comma", { addLabels: ["{{ inputs.x }}"] }, { x: "a,b" }, "ISSUE_LABEL_INVALID"],
    ["a label of two lines", { addLabels: ["{{ inputs.x }}"] }, { x: "a\nb" }, "ISSUE_LABEL_INVALID"],
    ["a label with a space at its end", { addLabels: ["{{ inputs.x }}"] }, { x: "a " }, "ISSUE_LABEL_INVALID"],
    ["a label of 101 characters", { addLabels: ["{{ inputs.x }}"] }, { x: "🗂".repeat(101) }, "ISSUE_LABEL_INVALID"],
    ["a label both added and removed", { addLabels: ["{{ inputs.x }}"], removeLabels: ["done"] }, { x: "done" }, "ISSUE_LABEL_CONFLICT"],
    ["a blank status", { status: "{{ inputs.x }}" }, { x: " " }, "ISSUE_STATUS_INVALID"],
    ["a status of two lines", { status: "{{ inputs.x }}" }, { x: "closed\nopen" }, "ISSUE_STATUS_INVALID"],
    ["a status GitHub does not know", { status: "{{ inputs.x }}" }, { x: "Done" }, "ISSUE_STATUS_INVALID"],
    ["an empty input", { status: "{{ inputs.x }}" }, { x: "" }, "TEMPLATE_MISSING"],
  ];
  for (const [what, update, values, code] of refused) {
    it(`[TC-PDAUTO-651] ${what} fails the step and sends nothing, the comment and the other labels included`, async () => {
      const h = await bench(["done"]);
      const ended = await run(h, flow({ comment: "Done here", ...update }, values));
      expect([ended.status, ended.code, ended.sent]).toEqual(["failed", code, []]);
      expect(h.github.issues[0]?.labels).toEqual(["done"]);
      // The value may be somebody's words, so the message does not quote it.
      if (values.x !== undefined && values.x.trim().length > 2 && code !== "ISSUE_STATUS_INVALID") expect(ended.message).not.toContain(values.x);
    });
  }

  it("[TC-PDAUTO-651] 100 characters that are emoji are a label, and a Jira label with a space inside sends nothing", async () => {
    const h = await bench();
    expect((await run(h, flow({ addLabels: ["{{ inputs.x }}"] }, { x: "🗂".repeat(100) }))).status).toBe("succeeded");
    expect(await run(h, flow({ addLabels: ["{{ inputs.x }}"], comment: "c" }, { x: "two words" }, "jira"), { kind: "jira" })).toMatchObject({ status: "failed", code: "ISSUE_LABEL_INVALID", sent: [] });
  });

  it("[TC-PDAUTO-651] a trial run says what it would send, filled in, and fails on what a run fails on", async () => {
    const h = await bench();
    const good = await run(h, flow({ addLabels: ["team-{{ inputs.x }}"], status: "{{ inputs.end }}" }, { x: "web", end: "closed" }), { dryRun: true });
    expect(good).toMatchObject({ status: "succeeded", output: { wouldSend: { addLabels: ["team-web"], status: "closed" } } });
    expect(good.sent.filter((each) => !each.startsWith("GET "))).toEqual([]);
    expect(await run(h, flow({ addLabels: ["{{ inputs.x }}"] }, { x: "a,b" }), { dryRun: true })).toMatchObject({ status: "failed", code: "ISSUE_LABEL_INVALID", sent: [] });
  });

  it("[TC-PDAUTO-651] a workflow saved while these were plain text loads and runs; braces that are no template fail in a sentence", async () => {
    const h = await bench();
    const versions = h.db.getRepository(WorkflowVersion);
    /** Stored as an older server stored it: what a save refuses now is put under a workflow that was saved. */
    const stored = async (update: Json): Promise<string> => {
      const { id } = await h.service.create(ORG, OWNER, flow({ status: "closed" }, {}));
      await versions.update({ workflowId: id }, { definition: JSON.stringify(flow(update, {})) });
      expect(JSON.stringify((await h.service.get(ORG, id)).definition)).toContain(JSON.stringify(update).slice(1, -1));
      return id;
    };
    expect(await h.step(await h.start(await stored({ addLabels: ["plain"], status: "closed" })), "up")).toMatchObject({ status: "succeeded", output: { added: ["plain"] } });
    const before = h.github.sent.length;
    for (const [update, code] of [[{ addLabels: ["{{ nope"] }, "TEMPLATE_SYNTAX"], [{ status: "{{ nodes.gone.output.key }}" }, "TEMPLATE_MISSING"]] as const) {
      const step = await h.step(await h.start(await stored(update)), "up");
      expect(step).toMatchObject({ status: "failed", code });
      expect(step?.message?.length).toBeGreaterThan(10);
    }
    expect(h.github.sent).toHaveLength(before);
  });
});
