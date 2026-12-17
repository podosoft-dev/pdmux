import { afterEach, describe, expect, it } from "bun:test";

import { AppException } from "../common/app-exception";
import { cleanEngineRuns, engineRun, flow, HOST, ORG, type EngineRun, type Json } from "./engine-run.fixture";
import realJudgeResult from "./fixtures/judge-result.json";
import { BUILD, OTHER_ORG_HOST, reads, saveFlow } from "./issue-save.fixture";

/** A host a node names itself is held to the workflow's host scope, by id and by tag. The fixtures' host carries `build`. */
afterEach(cleanEngineRuns);

const ELSEWHERE = "44444444-4444-4444-8444-444444444444";
const command = (hostId: string): Json => ({ id: "run", type: "host.exec", config: { hostId, command: "make" } });
const judge = (hostId: string): Json => ({ id: "run", type: "agent.judge", config: { hostId, prompt: "Is it ready?", choices: [{ id: "ready", description: "Go on" }, { id: "hold", description: "Stop" }] } });
const scoped = (node: Json, hostScope?: Json): Json => flow([node], [["start", "run"]], hostScope ? { hostScope } : {});
const says = { stdout: JSON.stringify({ ...realJudgeResult, result: "{}", structured_output: { choice: "ready", reason: "Yes" } }) };

async function ran(f: EngineRun, definition: Json): Promise<[string, string | null, number]> {
  f.answers.set("claude", says);
  const before = f.out.length;
  const run = await f.start(definition);
  const step = (await f.steps(run.id)).get("run")!;
  return [step.status, step.code, f.out.slice(before).filter((sent) => sent.kind === "exec").length];
}
const REFUSED: [string, string, number] = ["failed", "HOST_OUT_OF_SCOPE", 0];
const DONE: [string, null, number] = ["succeeded", null, 1];

describe("a host that a node names, against the workflow's host scope", () => {
  it("[TC-PDAUTO-140] a command on a host without any of the scope's tags fails and is not sent", async () => {
    const f = await engineRun();
    expect(await ran(f, scoped(command(HOST), { tags: ["lab"] }))).toEqual(REFUSED);
    expect(await ran(f, scoped(command(HOST), { tags: ["lab", "gpu"], hostIds: [HOST] }))).toEqual(REFUSED);
  });

  it("[TC-PDAUTO-141] an AI decision is held to the same scope, and asks nothing", async () => {
    const f = await engineRun();
    for (const scope of [{ tags: ["lab"] }, { hostIds: [ELSEWHERE] }, { tags: ["lab"], hostIds: [HOST] }]) expect(await ran(f, scoped(judge(HOST), scope))).toEqual(REFUSED);
    expect(await ran(f, scoped(judge(HOST), { tags: ["build"] }))).toEqual(DONE);
  });

  it("[TC-PDAUTO-142] a host outside the scope's ids is refused as before, whatever its tags", async () => {
    const f = await engineRun();
    expect(await ran(f, scoped(command(HOST), { hostIds: [ELSEWHERE] }))).toEqual(REFUSED);
    expect(await ran(f, scoped(command(HOST), { hostIds: [ELSEWHERE], tags: ["build"] }))).toEqual(REFUSED);
  });

  it("[TC-PDAUTO-143] a host inside it works: by a tag it carries, by its id, by both", async () => {
    const f = await engineRun();
    for (const scope of [{ tags: ["lab", "build"] }, { hostIds: [HOST] }, { hostIds: [ELSEWHERE, HOST], tags: ["build"] }]) expect(await ran(f, scoped(command(HOST), scope))).toEqual(DONE);
  });

  it("[TC-PDAUTO-144] without a scope, or with empty lists, every host does, and its tags are not asked for", async () => {
    const asked: string[] = [];
    const hosts = { list: async () => [], getView: async (_organizationId: string, id: string) => { asked.push(id); throw new AppException("HOST_NOT_FOUND", "Host not found", 404); }, getById: async () => null, heartbeatReceivedAt: () => null };
    const f = await engineRun({ hosts: hosts as never });
    for (const scope of [undefined, {}, { hostIds: [], tags: [] }]) expect(await ran(f, scoped(command(HOST), scope))).toEqual(DONE);
    expect(asked).toEqual([]);
    // A host nobody knows carries no tag: with a scope of tags nothing is sent to it.
    expect(await ran(f, scoped(command(HOST), { tags: ["build"] }))).toEqual(["failed", "HOST_NOT_FOUND", 0]);
  });

  it("[TC-PDAUTO-145] a command and a save to a host are judged alike", async () => {
    const e = await saveFlow();
    const scopes: Array<Json | undefined> = [undefined, {}, { tags: ["build"] }, { tags: ["lab"] }, { hostIds: [BUILD] }, { hostIds: [HOST] }, { hostIds: [BUILD], tags: ["lab"] }, { hostIds: [HOST], tags: ["build"] }];
    const alike: Array<string | null> = [];
    for (const [index, scope] of scopes.entries()) {
      const saved = await e.start(flow([reads({ folder: `work/${index}` })], [["start", "read"]], scope ? { hostScope: scope } : {}));
      const save = (await e.steps(saved.id)).get("read")!;
      const exec = (await e.steps((await e.start(scoped(command(BUILD), scope))).id)).get("run")!;
      expect([index, exec.status, exec.code]).toEqual([index, save.status, save.code]);
      alike.push(exec.code);
    }
    expect(alike).toEqual([null, null, null, "HOST_OUT_OF_SCOPE", null, "HOST_OUT_OF_SCOPE", "HOST_OUT_OF_SCOPE", "HOST_OUT_OF_SCOPE"]);
    expect(e.commands).toHaveLength(4);
    // Another organization's host is no host here, whatever it carries.
    const other = (await e.steps((await e.start(scoped(command(OTHER_ORG_HOST), { tags: ["build"] }))).id)).get("run")!;
    expect([other.status, other.code, other.organizationId]).toEqual(["failed", "HOST_NOT_FOUND", ORG]);
    // Seventeen runs through the engine. Measured: 1.2-1.8 s alone, 5.2 s while the API suite ran in three shards beside
    // lint and the web tests (past the 5 s default). The limit leaves room for a busier machine; it does not mean the runs may hang.
  }, 30_000);
});
