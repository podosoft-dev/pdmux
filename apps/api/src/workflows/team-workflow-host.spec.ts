import { afterEach, describe, expect, it } from "bun:test";

import { AgentExecService } from "../agents/agent-exec.service";
import { AppException } from "../common/app-exception";
import { cleanEngineRuns, engineRun, flow, ORG, type Json } from "./engine-run.fixture";

/**
 * ⚠ A run in a personal scope acts as `admin` there (`mcp-authority.service.ts`). A host somebody shared
 * with the workflow's owner is filed in that person's scope, and the engine reaches a node's host through
 * the run's scope alone (`AgentExecService.run`), so the run fails at that node without sending anything. It is refused when it runs,
 * not when it is saved: a node may name its host through a tag or a value only the run knows.
 */
afterEach(cleanEngineRuns);

const SHARED_HOST = "55555555-5555-4555-8555-555555555555";
const HOME = "personal:somebody-else";

describe("a member's own workflow and a host shared with them", () => {
  it("[TC-PDTEAM-050] a node naming the shared host fails as no such host, sends nothing, and the share's scope is never asked", async () => {
    const asked: string[] = [];
    // The real exec door (`AgentExecService.run`), over a host table that would answer the share's scope.
    const hosts = {
      get: async (scope: string) => {
        asked.push(scope);
        if (scope === HOME) throw new Error("asked the scope the host was shared from");
        throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
      },
    };
    const f = await engineRun({ exec: new AgentExecService({} as never, hosts as never) });
    const before = f.out.length;
    const definition: Json = flow([{ id: "run", type: "host.exec", config: { hostId: SHARED_HOST, command: "make" } }], [["start", "run"]]);
    const run = await f.start(definition);
    const step = (await f.steps(run.id)).get("run")!;
    expect([run.organizationId, step.status, step.code]).toEqual([ORG, "failed", "HOST_NOT_FOUND"]);
    expect(f.out.slice(before).filter((sent) => sent.kind === "exec")).toHaveLength(0);
    // The run's scope was asked, and only it.
    expect(asked.length).toBeGreaterThan(0);
    expect([...new Set(asked)]).toEqual([ORG]);
  });
});
