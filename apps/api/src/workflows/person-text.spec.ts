import { afterEach, describe, expect, it } from "bun:test";

import { cleanEngineRuns, engineRun, flow, HOST, ORG, OWNER, type EngineRun, type Json } from "./engine-run.fixture";
import type { WorkflowNotice } from "./workflow-engine";

afterEach(cleanEngineRuns);

const command = (id: string, extra: Json = {}): Json => ({ id, type: "host.exec", config: { hostId: HOST, command: id }, ...extra });
/** What a step that did not run would have said. */
const SAID = "{{ nodes.check.output.stdout }}";
const tell = (message = `check said: ${SAID}`): Json => ({ id: "tell", type: "notify", config: { title: `Stopped at ${SAID}`, message } });

/** An engine whose notifications are kept; `down` makes the next ones fail to send. */
async function heard(): Promise<EngineRun & { notices: WorkflowNotice[]; notifier: { down: boolean } }> {
  const e = await engineRun();
  const notices: WorkflowNotice[] = [];
  const notifier = { down: false };
  e.engine.setPorts({
    notifier: {
      notify: async (notice) => {
        if (notifier.down) throw new Error("The notifier is down");
        notices.push(notice);
      },
    },
  });
  return Object.assign(e, { notices, notifier });
}

/** A group whose first step leads to `check`; what follows the group hangs off `when`. */
const looped = (after: Json, when: string, first: Json = command("first"), max = 1): Json =>
  flow([{ id: "loop", type: "repeat", config: { max } }, { ...first, group: "loop" }, command("check", { group: "loop" }), after], [["start", "loop"], [String(first.id), "check"], ["check", "loop"], ["loop", String(after.id), when]]);

/** Outside a group: `first` goes to `check`, or on its failure straight to `after`, which reads what `check` said. */
const straight = (after: Json, before: Json[] = []): Json =>
  flow([...before, command("first"), command("check"), after], [["start", String(before[0]?.id ?? "first")], ...(before[0] ? [[String(before[0].id), "first"] as [string, string]] : []), ["first", "check"], ["first", String(after.id), "failure"], ["check", String(after.id)]]);

describe("[TC-PDAUTO-161] a notification about a group that failed at its first step", () => {
  it("[TC-PDAUTO-161] goes out with a mark where a step that did not run would have spoken", async () => {
    const e = await heard();
    e.answers.set("first", { exitCode: 1 });
    const run = await e.start(looped(tell(), "failure"));
    expect({ status: run.status, code: run.code }).toEqual({ status: "succeeded", code: null });
    expect(e.notices).toMatchObject([{ title: "Stopped at —", message: "check said: —" }]);
    expect(e.out.map((sent) => sent.what.command)).toEqual(["first"]);
  });
});

describe("[TC-PDAUTO-162] the same text on every other way past a step that did not run", () => {
  it("[TC-PDAUTO-162] a group that ended on a branch that is no failure", async () => {
    const e = await heard();
    const first = { id: "ready", type: "condition", config: { left: "{{ repeat.loop.pass }}", op: "eq", right: "7" } };
    const definition = looped(tell(), "false", first);
    const edges = definition.edges as Json[];
    const run = await e.start({ ...definition, edges: edges.map((edge) => (edge.from === "ready" ? { ...edge, when: "true" } : edge)) });
    expect(run.status).toBe("succeeded");
    expect(e.notices).toMatchObject([{ message: "check said: —" }]);
  });

  it("[TC-PDAUTO-162] outside a group, by the failure's own edge and by the default one", async () => {
    for (const byDefault of [false, true]) {
      const e = await heard();
      e.answers.set("first", { exitCode: 1 });
      const drawn = straight(tell());
      const definition = byDefault
        ? { ...drawn, edges: (drawn.edges as Json[]).filter((edge) => edge.when !== "failure"), defaults: { any: { failure: "tell" } } }
        : drawn;
      const run = await e.start(definition);
      expect({ byDefault, status: run.status, said: e.notices.map((notice) => notice.message) }).toEqual({ byDefault, status: "succeeded", said: ["check said: —"] });
    }
  });

  it("[TC-PDAUTO-162] a step that failed, read for what it would have said itself", async () => {
    const e = await heard();
    e.answers.set("check", { exitCode: 3, stdout: "two tests fail" });
    const run = await e.start(flow([command("check"), tell("{{ nodes.check.output.stdout }} / {{ nodes.check.output.verdict }}")], [["start", "check"], ["check", "tell", "failure"]]));
    expect(run.status).toBe("succeeded");
    expect(e.notices).toMatchObject([{ message: "two tests fail / —" }]);
  });
});

describe("[TC-PDAUTO-163] a hand-over", () => {
  it("[TC-PDAUTO-163] hands the run over though its text has no value, in every language", async () => {
    const e = await heard();
    e.answers.set("first", { exitCode: 1 });
    const run = await e.start(looped({ id: "tell", type: "handoff", config: { message: `Last: ${SAID}`, localized: { ko: { message: `ko: ${SAID}` } } } }, "failure"));
    expect({ status: run.status, code: run.code }).toEqual({ status: "handed-over", code: null });
    expect((await e.steps(run.id)).get("tell")?.output).toMatchObject({ message: "Last: —", localized: { ko: { message: "ko: —" } } });
  });
});

describe("[TC-PDAUTO-164] an approval and an issue's comment", () => {
  it("[TC-PDAUTO-164] an approval shows the person what is missing", async () => {
    const e = await heard();
    e.answers.set("first", { exitCode: 1 });
    const options = [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }];
    const run = await e.start(straight({ id: "tell", type: "approval", config: { title: `Delete ${SAID}?`, message: `It said ${SAID}`, options, localized: { ko: { title: `ko ${SAID}` } } } }));
    const step = (await e.steps(run.id)).get("tell");
    expect(step).toMatchObject({ status: "waiting", output: { title: "Delete —?", message: "It said —", localized: { ko: { title: "ko —" } } } });
  });

  it("[TC-PDAUTO-164] a comment says it, and the issue it goes to still has to be there", async () => {
    const e = await heard();
    e.answers.set("first", { exitCode: 1 });
    const update = (issue: string): Json => ({ id: "tell", type: "issue.update", config: { connection: "tracker", issue, comment: `Stopped. ${SAID}` } });
    await e.start(straight(update("acme/app#7")));
    const bodies = e.out.filter((sent) => sent.kind === "http").map((sent) => String(sent.what.body ?? ""));
    expect(bodies.filter((body) => body.includes("Stopped. —"))).toHaveLength(1);

    e.out.length = 0;
    const run = await e.start(straight(update(`acme/app#${SAID}`)));
    expect({ status: run.status, code: run.code, sent: e.out.map((sent) => sent.kind) }).toEqual({ status: "failed", code: "TEMPLATE_MISSING", sent: ["exec"] });
  });
});

describe("[TC-PDAUTO-165] a setting a machine reads", () => {
  const pick = { id: "pick", type: "session.pick", config: { want: "shell" } };
  const cases: Array<[string, Json, Json[]?]> = [
    ["an argument", { type: "host.exec", config: { hostId: HOST, command: "rm", args: ["-rf", `work/${SAID}`] } }],
    ["an argument that is the value alone", { type: "host.exec", config: { hostId: HOST, command: "rm", args: [SAID] } }],
    ["a folder", { type: "host.exec", config: { hostId: HOST, command: "rm", cwd: `~/work/${SAID}` } }],
    ["a prompt", { type: "agent.prompt", config: { session: "pick", text: `Fix ${SAID}` } }, [pick]],
    ["a condition", { type: "condition", config: { left: SAID, op: "eq", right: "x" } }],
    ["a request's body", { type: "http.request", config: { connection: "api", method: "POST", path: "/x", body: { said: SAID } } }],
    ["a request's path", { type: "http.request", config: { connection: "api", method: "GET", path: `/x/${SAID}` } }],
    ["a notification's key", { type: "notify", config: { title: "x", key: SAID, minIntervalMinutes: 5 } }],
  ];
  for (const [what, after, before] of cases) {
    it(`[TC-PDAUTO-165] ${what} still fails, and nothing is sent`, async () => {
      const e = await heard();
      e.answers.set("first", { exitCode: 1 });
      const run = await e.start(straight({ id: "tell", ...after }, before));
      expect({ status: run.status, code: run.code }).toEqual({ status: "failed", code: "TEMPLATE_MISSING" });
      expect(e.out.map((sent) => sent.what.command ?? sent.kind)).toEqual(["first"]);
      expect(e.notices).toEqual([]);
    });
  }
});

describe("[TC-PDAUTO-166] an input that is not there", () => {
  it("[TC-PDAUTO-166] still fails the notification that reads it", async () => {
    const e = await heard();
    const run = await e.start(flow([{ id: "tell", type: "notify", config: { title: "Done", message: "For {{ inputs.who }}" } }], [["start", "tell"]], { inputs: [{ key: "who", label: "Who", type: "string" }] }));
    expect({ status: run.status, code: run.code }).toEqual({ status: "failed", code: "TEMPLATE_MISSING" });
    expect(e.notices).toEqual([]);
  });
});

describe("[TC-PDAUTO-167] a group that failed in its second pass", () => {
  it("[TC-PDAUTO-167] is told with what the step said in the first", async () => {
    const e = await heard();
    let calls = 0;
    e.answers.set("first", Object.defineProperty({}, "exitCode", { enumerable: true, get: () => (++calls > 1 ? 1 : 0) }));
    e.answers.set("check", { stdout: "two tests fail" });
    const run = await e.start(looped(tell(`pass {{ repeat.loop.pass }}: ${SAID}`), "failure", command("first"), 3));
    expect(run.status).toBe("succeeded");
    expect(e.out.map((sent) => sent.what.command)).toEqual(["first", "check", "first"]);
    expect(e.notices).toMatchObject([{ message: "pass 2: two tests fail" }]);
  });
});

describe("[TC-PDAUTO-169] continuing from such a notification", () => {
  it("[TC-PDAUTO-169] is offered, and sends it with the mark", async () => {
    const e = await heard();
    e.answers.set("first", { exitCode: 1 });
    e.notifier.down = true;
    const old = await e.start(looped(tell(), "failure"));
    expect(old.status).toBe("failed");
    expect((await e.steps(old.id)).get("tell")?.status).toBe("failed");
    e.notifier.down = false;
    const next = await e.service.continueRun(ORG, old.id, OWNER, { nodeId: "tell" });
    await e.settle();
    expect((await e.run(next.id)).status).toBe("succeeded");
    expect(e.notices).toMatchObject([{ message: "check said: —" }]);
  });
});
