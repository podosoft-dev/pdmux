import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomUUID } from "node:crypto";

import { engineFlow, HOST } from "./engine.fixture";
import { afterRestart, OTHER_HOST, restartHarnesses } from "./exec-restart.fixture";

/** A plain command step whose command was running when the server started again. */

setDefaultTimeout(20_000);
const harness = restartHarnesses();

const make = () => engineFlow(
  [{ id: "build", type: "host.exec", config: { hostId: HOST, command: "make", args: ["all"] } }, { id: "after", type: "host.exec", config: { hostId: HOST, command: "after", args: [] } }],
  [["start", "build"], ["build", "after"]],
);

describe("[TC-PDAUTO-283] a command step whose command ran across a restart", () => {
  it("[TC-PDAUTO-283] takes the result the agent sends after the restart and goes on", async () => {
    const h = await harness();
    const { runId } = await h.start(make());
    expect(await afterRestart(h, 0, { exitCode: 0, stdout: "built\n" })).toBe(true);
    const build = (await h.steps(runId)).get("build")!;
    expect(build.status).toBe("succeeded");
    expect(build.output?.stdout).toBe("built\n");
    expect(h.execs.map((one) => one.command)).toEqual(["make", "after"]);
  });

  it("[TC-PDAUTO-283] does not take a result from another host, or for a command no step sent", async () => {
    const h = await harness();
    const { runId } = await h.start(make());
    expect(await afterRestart(h, 0, { stdout: "built\n" }, OTHER_HOST)).toBe(false);
    expect(await h.engine.takeExecResult(HOST, { commandId: randomUUID(), exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false, code: null, message: "" })).toBe(false);
    expect((await h.steps(runId)).get("build")!.status).toBe("waiting");
    expect(h.execs).toHaveLength(1);
  });
});

describe("[TC-PDAUTO-394] what a command reported of itself, across a restart", () => {
  it("[TC-PDAUTO-394] is read from the late answer, and only where the author asked for it", async () => {
    const said = { costUsd: 0.25, transcriptPath: "/home/somebody/.claude/projects/x/1.jsonl" };
    for (const report of [true, false]) {
      const h = await harness();
      const { runId } = await h.start(engineFlow([{ id: "ask", type: "host.exec", config: { hostId: HOST, command: "ask-an-ai", report } }], [["start", "ask"]]));
      expect(await afterRestart(h, 0, { stdout: `pdmux-report: ${JSON.stringify(said)}\nbye\n` })).toBe(true);
      const ask = (await h.steps(runId)).get("ask")!;
      expect(ask.status).toBe("succeeded");
      expect(ask.output?.costUsd).toBe(report ? said.costUsd : undefined);
      expect(ask.output?.transcriptPath).toBe(report ? said.transcriptPath : undefined);
    }
  });
});
