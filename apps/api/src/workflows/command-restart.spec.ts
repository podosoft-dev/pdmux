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
