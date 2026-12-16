import { afterEach, describe, expect, it } from "bun:test";

import { cleanEngineRuns, engineRun, flow, HOST, ORG, OWNER, type EngineRun, type Json } from "./engine-run.fixture";

afterEach(cleanEngineRuns);

/** What `check`, the group's last step, said: in the first pass it has not run. */
const SAID = "{{ nodes.check.output.stdout }}";
const command = (id: string, config: Json = {}): Json => ({ id, type: "host.exec", group: "loop", config: { hostId: HOST, command: id, ...config } });

/** A group of `first`, then `check`, whose failure starts the next pass. */
const looped = (first: Json, before: Json[] = [], inside: Json[] = []): Json => {
  const outer = before.map((node) => String(node.id));
  const order = ["start", ...outer, "loop"];
  return flow(
    [...before, { id: "loop", type: "repeat", config: { max: 2 } }, { group: "loop", ...first }, ...inside, command("check")],
    [...order.slice(1).map((id, index) => [order[index] ?? "", id] as [string, string]), [String(first.id), "check"], ["check", "loop", "failure"]],
  );
};
const commands = (e: EngineRun): unknown[] => e.out.filter((sent) => sent.kind === "exec").map((sent) => [sent.what.command, ...((sent.what.args as string[] | undefined) ?? [])].join(" "));

describe("[TC-PDAUTO-172] a command in the first pass that reads a step which has not run", () => {
  const pick = { id: "pick", type: "session.pick", config: { want: "shell" } };
  const cases: Array<[string, Json, Json[]?]> = [
    ["part of an argument", command("rm", { args: ["-rf", `work/${SAID}`] })],
    ["a whole argument", command("rm", { args: ["-rf", SAID] })],
    ["its folder", command("rm", { cwd: `~/work/${SAID}` })],
    ["a folder that is nothing else", command("rm", { cwd: SAID })],
    ["a value an outcome sets", command("rm", { outcomes: [{ name: "ok", when: { exit: 0 }, set: { folder: `work/${SAID}` } }] })],
    ["a line for the CLI's shell", { id: "rm", type: "agent.prompt", config: { session: "pick", text: `! rm -rf work/${SAID}` } }, [pick]],
    ["a request's path", { id: "rm", type: "http.request", config: { connection: "api", method: "DELETE", path: `/work/${SAID}` } }],
  ];
  for (const [what, first, before] of cases) {
    it(`[TC-PDAUTO-172] ${what}: the step fails and nothing is sent`, async () => {
      const e = await engineRun();
      const definition = looped(first, before);
      if (what === "a value an outcome sets") (definition.edges as Json[]).push({ id: "ok", from: "rm", to: "check", when: "ok" });
      const run = await e.start(definition);
      expect({ status: run.status, code: run.code }).toEqual({ status: "failed", code: "TEMPLATE_MISSING" });
      expect((await e.steps(run.id)).get("rm")).toMatchObject({ status: "failed", code: "TEMPLATE_MISSING" });
      // An outcome is read from what the command answered, so that one has run; nothing after it has.
      expect(e.out.map((sent) => sent.what.command ?? sent.kind)).toEqual(what === "a value an outcome sets" ? ["rm"] : []);
    });
  }
});

describe("[TC-PDAUTO-173] what the failed step says", () => {
  it("[TC-PDAUTO-173] names the setting, the value and the way to go round it", async () => {
    const e = await engineRun();
    const run = await e.start(looped(command("rm", { args: ["-rf", `work/${SAID}`] })));
    const message = "args.1: nodes.check.output.stdout has no value yet, because check has not finished in this repeat group. Put a condition on {{ repeat.loop.pass }} before this step, and send the first pass a way that does not use it";
    expect((await e.steps(run.id)).get("rm")?.message).toBe(message);
    expect(run.message).toContain(message);
  });

  it("[TC-PDAUTO-173] that way works: the first pass takes another one, the next uses the value", async () => {
    const e = await engineRun();
    let checks = 0;
    e.answers.set("check", Object.defineProperties({}, { stdout: { enumerable: true, value: "lint" }, exitCode: { enumerable: true, get: () => (++checks === 1 ? 1 : 0) } }));
    const run = await e.start({
      ...flow(
        [
          { id: "loop", type: "repeat", config: { max: 3 } },
          { id: "fresh", type: "condition", group: "loop", config: { left: "{{ repeat.loop.pass }}", op: "eq", right: "1" } },
          command("build", { args: ["all"] }), command("fix", { args: [SAID] }), command("check"),
        ],
        [["start", "loop"], ["fresh", "build", "true"], ["fresh", "fix", "false"], ["build", "check"], ["fix", "check"], ["check", "loop", "failure"]],
      ),
    });
    expect({ status: run.status, message: run.message }).toEqual({ status: "succeeded", message: null });
    expect(commands(e)).toEqual(["build all", "check", "fix lint", "check"]);
  });
});

describe("[TC-PDAUTO-174] a prompt and a condition in the first pass", () => {
  it("[TC-PDAUTO-174] read such a value as empty, as before", async () => {
    const e = await engineRun();
    const ready = { id: "ready", type: "condition", config: { left: `[${SAID}]`, op: "eq", right: "[]" } };
    const definition = looped(ready, [], []);
    const edges = (definition.edges as Json[]).map((edge) => (edge.from === "ready" ? { ...edge, when: "true" } : edge));
    const run = await e.start({ ...definition, edges });
    expect(run.status).toBe("succeeded");
    expect(commands(e)).toEqual(["check"]);

    const asked = await engineRun();
    await asked.start(looped({ id: "ask", type: "agent.prompt", config: { session: "pick", text: `Fix this: [${SAID}]` } }, [{ id: "pick", type: "session.pick", config: { want: "shell" } }]));
    expect(asked.out.filter((sent) => sent.kind === "dispatch")).toMatchObject([{ what: { text: "Fix this: []" } }]);
  });
});

describe("[TC-PDAUTO-175] from the second pass on", () => {
  it("[TC-PDAUTO-175] the command goes out with what the step left in the pass before", async () => {
    const e = await engineRun();
    e.answers.set("check", { stdout: "lint", exitCode: 1 });
    const again = command("fix", { args: [`--only=${SAID}`], cwd: `~/work/${SAID}` });
    const run = await e.start(flow(
      [{ id: "loop", type: "repeat", config: { max: 2 } }, { id: "fresh", type: "condition", group: "loop", config: { left: "{{ repeat.loop.pass }}", op: "eq", right: "1" } }, again, command("check")],
      [["start", "loop"], ["fresh", "check", "true"], ["fresh", "fix", "false"], ["fix", "check"], ["check", "loop", "failure"]],
    ));
    expect(run.status).toBe("succeeded");
    expect(e.out.map((sent) => sent.what)).toMatchObject([{ command: "check" }, { command: "fix", args: ["--only=lint"], cwd: "~/work/lint" }, { command: "check" }]);
  });

  it("[TC-PDAUTO-175] and fails when that step left no such value", async () => {
    const e = await engineRun();
    e.answers.set("check", { stdout: "lint", exitCode: 1 });
    const run = await e.start(flow(
      [{ id: "loop", type: "repeat", config: { max: 2 } }, { id: "fresh", type: "condition", group: "loop", config: { left: "{{ repeat.loop.pass }}", op: "eq", right: "1" } }, command("fix", { args: ["work/{{ nodes.check.output.folder }}"] }), command("check")],
      [["start", "loop"], ["fresh", "check", "true"], ["fresh", "fix", "false"], ["fix", "check"], ["check", "loop", "failure"]],
    ));
    expect({ status: run.status, code: run.code }).toEqual({ status: "failed", code: "TEMPLATE_MISSING" });
    expect((await e.steps(run.id)).get("fix")?.message).toBe("Nothing at nodes.check.output.folder");
    expect(commands(e)).toEqual(["check"]);
  });
});

describe("[TC-PDAUTO-176] before a run", () => {
  it("[TC-PDAUTO-176] a dry run fails in the first pass as a run does, with nothing sent", async () => {
    const e = await engineRun();
    const run = await e.start(looped(command("rm", { args: ["-rf", `work/${SAID}`] })), {}, { dryRun: true });
    expect({ dryRun: run.dryRun, status: run.status, code: run.code, sent: e.out }).toEqual({ dryRun: true, status: "failed", code: "TEMPLATE_MISSING", sent: [] });
  });

  it("[TC-PDAUTO-176] and continuing such a run from that step is refused", async () => {
    const e = await engineRun();
    const old = await e.start(looped(command("rm", { args: ["-rf", `work/${SAID}`] })));
    const refused = await e.service.continueRun(ORG, old.id, OWNER, { nodeId: "rm" }).then(() => null, (error: { code?: string }) => error.code);
    expect(refused).toBe("CONTINUE_REFERENCE_UNRESOLVED");
  });
});
