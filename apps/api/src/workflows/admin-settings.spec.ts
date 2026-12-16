import { afterEach, describe, expect, it } from "bun:test";

import { cleanEngineRuns, flow, MEMBER, OWNER, type Json } from "./engine-run.fixture";
import { cleanFixtures, fixture, ORG } from "./workflow-http.fixture";

afterEach(cleanEngineRuns);
afterEach(cleanFixtures);

const bypass = (extra: Json = {}): Json => flow(
  [{ id: "pick", type: "session.pick", config: { want: "shell" } }, { id: "launch", type: "agent.start", config: { program: "claude", permissionMode: "bypass" } }],
  [["start", "pick"], ["pick", "launch"]],
  extra,
);
const webhook = (extra: Json = {}): Json => flow([{ id: "wait", type: "delay", config: { ms: 1_000 } }], [["start", "wait"]], { trigger: { type: "trigger.webhook" }, ...extra });

describe("[TC-PDAUTO-128] a refusal says which setting only an administrator saves", () => {
  it("[TC-PDAUTO-128] [TC-PDAUTO-129] bypass without allowBypass is BYPASS_NOT_ALLOWED as before, and its message says who can save the setting", async () => {
    const { service } = await fixture();
    for (const actor of [MEMBER, OWNER]) {
      await expect(service.create(ORG, actor, bypass())).rejects.toMatchObject({
        code: "WORKFLOW_INVALID",
        statusCode: 400,
        details: { issues: [{ code: "BYPASS_NOT_ALLOWED", nodeId: "launch", message: expect.stringMatching(/allowBypass: true.*only a fleet administrator can save/) }] },
      });
    }
  });

  it("[TC-PDAUTO-130] with allowBypass, someone who is not one is told it is allowBypass", async () => {
    const { service } = await fixture();
    await expect(service.create(ORG, MEMBER, bypass({ allowBypass: true }))).rejects.toMatchObject({ code: "FLEET_ADMIN_REQUIRED", statusCode: 403, details: { setting: "allowBypass" } });
    const mine = await service.create(ORG, MEMBER, webhook());
    await expect(service.update(ORG, mine.id, MEMBER, bypass({ allowBypass: true }))).rejects.toMatchObject({ code: "FLEET_ADMIN_REQUIRED", details: { setting: "allowBypass" } });
  });

  it("[TC-PDAUTO-131] a webhook workflow that asks nobody before a start is told it is requireStartApproval", async () => {
    const { service } = await fixture();
    await expect(service.create(ORG, MEMBER, webhook({ requireStartApproval: false }))).rejects.toMatchObject({ code: "FLEET_ADMIN_REQUIRED", statusCode: 403, details: { setting: "requireStartApproval" } });
    // Leaving the approval on takes no administrator.
    expect((await service.create(ORG, MEMBER, webhook())).id).toBeString();
  });

  it("[TC-PDAUTO-133] an administrator saves both, as before", async () => {
    const { service } = await fixture();
    expect((await service.create(ORG, OWNER, bypass({ allowBypass: true }))).definition.allowBypass).toBe(true);
    expect((await service.create(ORG, OWNER, webhook({ requireStartApproval: false }))).definition.requireStartApproval).toBe(false);
  });
});
