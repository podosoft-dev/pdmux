import { describe, expect, it, setDefaultTimeout } from "bun:test";

import type { ExecResult } from "@pdmux/protocol";

import { AgentExecService } from "../agents/agent-exec.service";
import { AgentIngestService } from "../agents/agent-ingest.service";
import { engineFlow, HOST } from "./engine.fixture";
import { commandIdOf, restartHarnesses } from "./exec-restart.fixture";

/**
 * The result of a command that ran across a server restart, as the agent sends it once it is welcomed again:
 * a raw `execResult` frame through the socket's ingest, the exec service and its unclaimed hand-off, the way
 * `workflow.module.ts` wires them. The other restart specs call `takeExecResult` directly.
 */

setDefaultTimeout(20_000);
const harness = restartHarnesses();

const make = () => engineFlow(
  [{ id: "build", type: "host.exec", config: { hostId: HOST, command: "make", args: ["all"] } }, { id: "after", type: "host.exec", config: { hostId: HOST, command: "after", args: [] } }],
  [["start", "build"], ["build", "after"]],
);

describe("[TC-PDAUTO-286] a command result that comes in through the socket after a restart", () => {
  it("[TC-PDAUTO-286] reaches the step that waits for it, and a second copy changes nothing", async () => {
    const h = await harness();
    const { runId } = await h.start(make());
    // The server started again: the step's waiter is gone with the old process.
    h.loseQueue();
    const taken: Promise<unknown>[] = [];
    const exec = new AgentExecService({} as never, {} as never);
    exec.onUnclaimed((hostId, result) => {
      const one = h.engine.takeExecResult(hostId, result);
      taken.push(one);
      return one;
    });
    // Only the exec service is reached by an `execResult` frame.
    const ingest = new AgentIngestService({} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, exec, {} as never);
    const result: ExecResult = { commandId: commandIdOf(h, 0), exitCode: 0, stdout: "built\n", stderr: "", truncated: false, timedOut: false, code: null, message: "" };
    const frame = JSON.parse(JSON.stringify({ type: "execResult", result })) as unknown;

    expect(await ingest.handle(HOST, frame)).toEqual({ ok: true, type: "execResult" });
    expect(await Promise.all(taken)).toEqual([true]);
    await h.drain();
    const build = (await h.steps(runId)).get("build")!;
    expect(build.status).toBe("succeeded");
    expect(build.output?.stdout).toBe("built\n");
    expect(h.execs.map((one) => one.command)).toEqual(["make", "after"]);

    expect(await ingest.handle(HOST, frame)).toEqual({ ok: true, type: "execResult" });
    expect(await Promise.all(taken)).toEqual([true, false]);
    await h.drain();
    expect((await h.steps(runId)).get("build")!.status).toBe("succeeded");
    expect(h.execs.map((one) => one.command)).toEqual(["make", "after"]);
  });
});
