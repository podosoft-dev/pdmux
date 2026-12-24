import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { WORKFLOW_SCHEMA } from "@pdmux/core";

import { LIVE_ADMIN, startLiveApi, type LiveApi, type Who } from "../testing/live-api";

/** A key's run of one node on the running API: the permission and the key are looked at again when it starts (docs/MCP.md §1). */

type Json = Record<string, unknown>;
let api: LiveApi;
let owner: Who;

async function ok(who: Who, method: string, path: string, body?: unknown): Promise<Json> {
  const answer = await api.ask(who, method, path, body);
  if (answer.status > 299) throw new Error(`${method} ${path}: ${answer.status} ${String(answer.code)}`);
  return answer.body;
}

beforeAll(async () => {
  api = await startLiveApi({ LOG_LEVEL: "error" });
  owner = (await api.signIn(LIVE_ADMIN)).who;
  await ok(owner, "PUT", "/account/settings", { workflowsEnabled: true });
}, 60_000);
afterAll(async () => { await api?.stop(); });

describe("a key's run of one node that waited for a drain", () => {
  it("[TC-PDMCP-414] ends without asking the AI once the permission was taken back or the key deleted, and goes on while both are there", async () => {
    const hostId = String((await ok(owner, "POST", "/hosts", { label: "build box" })).id);
    const position = { x: 0, y: 0 };
    const definition = {
      schema: WORKFLOW_SCHEMA, name: "One judge", inputs: [],
      nodes: [
        { id: "start", type: "trigger.manual", config: {}, position },
        { id: "judge", type: "agent.judge", config: { hostId, prompt: "Ready?", choices: [{ id: "yes", description: "Go on" }, { id: "no", description: "Stop" }] }, position },
      ],
      edges: [{ id: "e1", from: "start", to: "judge", when: "success" }],
    };
    const changes: Array<(keyId: string, permissionId: string) => Promise<unknown>> = [
      (_, permissionId) => ok(owner, "DELETE", `/account/api-key-permissions/${permissionId}`),
      (keyId) => ok(owner, "DELETE", `/account/api-keys/${keyId}`),
      async () => undefined,
    ];
    await ok(owner, "PUT", "/workflows/drain", { draining: true });
    const runs: string[] = [];
    for (const change of changes) {
      const { id } = await ok(owner, "POST", "/workflows", { definition });
      const key = await ok(owner, "POST", "/account/api-keys", { name: `key ${crypto.randomUUID().slice(0, 8)}`, tier: "write", scopes: [] });
      const { permissions } = (await ok(owner, "POST", "/account/api-key-permissions", { keyId: key.id, permissions: ["runs:override"], days: 7 })) as { permissions: { id: string }[] };
      const { run } = (await ok({ "x-api-key": String(key.key) }, "POST", `/workflows/${String(id)}/node-runs`, { nodeId: "judge" })) as { run: { id: string } };
      await change(String(key.id), String(permissions[0]?.id));
      runs.push(run.id);
    }
    await ok(owner, "PUT", "/workflows/drain", { draining: false });

    const read = async (id: string): Promise<string> => {
      const body = await ok(owner, "GET", `/workflows/runs/${id}`);
      const run = (body.run ?? body) as { code: string | null; status: string };
      return run.code ?? run.status;
    };
    const came: string[] = [];
    for (const id of runs) {
      let now = await read(id);
      for (let tries = 0; tries < 100 && ["queued", "running"].includes(now) && id !== runs[2]; tries += 1) {
        await Bun.sleep(100);
        now = await read(id);
      }
      came.push(now);
    }
    // The last goes on: no agent answers for its host here, so it stays at its step.
    await Bun.sleep(500);
    came[2] = await read(runs[2]!);
    expect(came).toEqual(["KEY_PERMISSION_GONE", "KEY_GONE", "running"]);
  }, 40_000);
});
