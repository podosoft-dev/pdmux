import { expect, it } from "bun:test";
import { createHmac } from "node:crypto";
import type { DataSource } from "typeorm";

import { CLOUDFLARE_CHOICE, fakeCloudflare } from "../integrations/cloudflare-answers.fixture";
import { IntegrationConnection } from "../integrations/integration-connection.entity";
import { CloudflareTokenPlace } from "./cloudflare-token";
import { cloudflareOver, hooked, kindBench, OWNER, workflowsOver } from "./secret-request-kinds.fixture";
import { WorkflowWebhookPlace } from "./workflow-webhook";

export const CF_TOKEN = "cf_tk-entered-by-a-person-553";

export function webhookBench(db: DataSource) {
  const workflows = workflowsOver(db);
  const bench = kindBench(db, new WorkflowWebhookPlace(() => workflows.service));
  return { ...bench, ...workflows, workflow: async (config = {}): Promise<string> => (await workflows.service.create(bench.org, OWNER, hooked(config))).id };
}

export function cloudflareBench(db: DataSource) {
  const { fetch, heard } = fakeCloudflare(CF_TOKEN);
  const cloudflare = cloudflareOver(db, fetch);
  const bench = kindBench(db, new CloudflareTokenPlace(cloudflare));
  return { ...bench, cloudflare, heard, connections: () => db.getRepository(IntegrationConnection).findBy({ organizationId: bench.org }) };
}

/** What has to hold on SQLite and on PostgreSQL alike. */
export function kindCases(open: () => DataSource): void {
  it("[TC-PDMCP-556] of ten presses at once, through two processes, one makes an address, and that one works", async () => {
    const at = webhookBench(open());
    const workflow = await at.workflow({ signature: true });
    const old = await at.service.rotateWebhook(at.org, workflow, OWNER);
    const id = await at.ask(workflow);
    const answers = await Promise.allSettled(Array.from({ length: 10 }, (_, nth) => at.send(id, {}, nth)));
    const made = answers.flatMap((answer) => (answer.status === "fulfilled" ? [answer.value] : []));
    const refused = answers.flatMap((answer) => (answer.status === "rejected" ? [answer.reason as { code: string; details: unknown }] : []));
    expect(made).toHaveLength(1);
    expect(refused.map(({ code, details }) => [code, details])).toEqual(Array.from({ length: 9 }, () => ["SECRET_REQUEST_CLOSED", { state: "stored" }]));
    const { url, secret } = made[0]!.webhook!;
    expect(await at.deliver(url, { "x-pdmux-signature": `sha256=${createHmac("sha256", secret!).update("{}").digest("hex")}` })).toBe("ok");
    expect(await at.deliver(old.url)).toBe("WEBHOOK_NOT_FOUND");
  });

  it("[TC-PDMCP-556] a press that ends the request while another press, the page or the AI reads it is seen as stored, not as another's change", async () => {
    const at = webhookBench(open());
    for (const [nth, read] of [(id: string) => at.tried(id), (id: string) => at.state(id), async (id: string) => (await at.view(id)).state].entries()) {
      const id = await at.ask(await at.workflow(), {}, `reader-${nth}`);
      let pressed = "";
      at.set.beforeLook = async () => { at.set.beforeLook = async () => undefined; pressed = await at.tried(id); };
      expect([nth, await read(id), pressed]).toEqual([nth, nth === 0 ? "SECRET_REQUEST_CLOSED stored" : "stored", "ok"]);
    }
  });

  it("[TC-PDMCP-556] a workflow deleted, changed or given another address between the check and the press gets no new one", async () => {
    const at = webhookBench(open());
    for (const [nth, [change, state]] of ([
      [(id: string) => at.service.remove(at.org, id, OWNER), "target-gone"],
      [(id: string) => at.service.update(at.org, id, OWNER, hooked({}, "trigger.manual")), "target-gone"],
      [(id: string) => at.service.rotateWebhook(at.org, id, OWNER), "address-changed"],
    ] as const).entries()) {
      const workflow = await at.workflow();
      const id = await at.ask(workflow, {}, `key-${nth}`);
      let given: unknown;
      at.set.between = async () => { at.set.between = async () => undefined; given = await change(workflow); };
      expect(await at.tried(id)).toBe(`SECRET_REQUEST_CLOSED ${state}`);
      expect(await at.state(id)).toBe(state);
      if (state === "address-changed") expect(await at.deliver((given as { url: string }).url)).toBe("ok");
    }
  });

  it("[TC-PDMCP-560] a webhook's signature or a Cloudflare domain that changed since the page was read, or before the writing, stores nothing", async () => {
    const at = webhookBench(open());
    const workflow = await at.workflow({ signature: true });
    const id = await at.ask(workflow);
    const turn = (signature: boolean): Promise<unknown> => at.service.update(at.org, workflow, OWNER, hooked(signature ? { signature: true } : {}));
    await turn(false);
    expect(await at.tried(id)).toBe("SECRET_REQUEST_CHANGED");
    expect((await at.view(id)).detail).toMatchObject({ workflow: { signature: false } });
    at.set.between = async () => { at.set.between = async () => undefined; await turn(true); };
    expect(await at.tried(id)).toBe("SECRET_REQUEST_CHANGED");
    expect(await at.view(id)).toMatchObject({ state: "waiting", replaces: false });
    expect((await at.send(id)).webhook!.secret).toEqual(expect.any(String));

    const cloud = cloudflareBench(open());
    const values = { apiToken: CF_TOKEN, ...CLOUDFLARE_CHOICE };
    await cloud.cloudflare.put(cloud.org, values);
    const second = await cloud.ask();
    cloud.set.between = async () => { cloud.set.between = async () => undefined; await cloud.cloudflare.put(cloud.org, { ...values, baseDomain: "theirs.example.com" }); };
    expect(await cloud.tried(second, values)).toBe("SECRET_REQUEST_CHANGED");
    expect((await cloud.connections()).map(({ config }) => config.baseDomain)).toEqual(["theirs.example.com"]);
    await cloud.view(second);
    expect(await cloud.tried(second, values)).toBe("ok");
  });

  it("[TC-PDMCP-553] of two first connections at once one is stored, and a token never lands in the place of another connection", async () => {
    const at = cloudflareBench(open());
    const values = { apiToken: CF_TOKEN, ...CLOUDFLARE_CHOICE };
    const id = await at.ask();
    const both = await Promise.all([at.tried(id, values), codeOfPut(at.cloudflare.put(at.org, values))]);
    expect(both.filter((code) => code === "ok").length).toBeGreaterThanOrEqual(1);
    expect(await at.connections()).toHaveLength(1);

    // Disconnected and connected again by somebody else, between the check and the writing.
    const second = await at.ask();
    at.set.between = async () => {
      at.set.between = async () => undefined;
      await at.cloudflare.removeConnection(at.org);
      await at.cloudflare.put(at.org, { ...values, baseDomain: "theirs.example.com" });
    };
    expect(await at.tried(second, values)).toBe("SECRET_REQUEST_CLOSED target-gone");
    expect((await at.connections()).map(({ config }) => config.baseDomain)).toEqual(["theirs.example.com"]);
  });
}

/** The settings page's own way, which has no answer for losing that race but the database's. */
const codeOfPut = (work: Promise<unknown>): Promise<string> => work.then(() => "ok", () => "lost");
