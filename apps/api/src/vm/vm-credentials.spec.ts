import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Elysia } from "elysia";
import "reflect-metadata";

import { AgentEnrollment } from "../agents/agent-enrollment.entity";
import { AgentEnrollmentsService } from "../agents/agent-enrollments.service";
import type { AgentTokensService } from "../agents/agent-tokens.service";
import { AppException } from "../common/app-exception";
import { ServiceRegistry, type AppContext } from "../core/services";
import { granterOf, JUDGED_EARLIER, NOBODY } from "../fleet/credential-grant";
import { credentialsHarness, refusal, type CredentialsHarness } from "../host-credentials/host-credentials.fixture";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { isConfirmed } from "./vm-providers.service";
import { ORG, providerInput, SERVER_URL, vmHarness, type VmHarness } from "./testing/vm-harness";
import { VmFleetTools } from "./vm-mcp";
import { vmHttpPlugin } from "./vm.http";
import { machineEnrollment } from "./vm.module";
import { VM } from "./vm.module-key";

/** A new machine's tags, and a machine's new code, where they carry host credentials. */
const person = { user: { id: "u-admin", name: "Admin", role: "admin" }, session: { activeOrganizationId: ORG } };
const key = { ...person, apiKey: { keyId: "k", tier: "admin" as const } };

let credentials: CredentialsHarness;
beforeEach(async () => {
  credentials = await credentialsHarness();
  await credentials.service.create(ORG, { name: "gh", kind: "env", target: "GH_TOKEN", value: "a-value-to-keep", targets: [{ tag: "vault" }] }, "u1");
});
afterEach(async () => { await credentials.close(); });

type Answer = { status: number; id?: string; hostId?: string; code?: string; confirmed?: boolean; settingsKey?: string };
interface Server { harness: VmHarness; providerId: string; receiving: Set<string>; ask: (path: string, body?: unknown, method?: string, as?: unknown) => Promise<Answer>; audits: unknown[] }

/** The machine routes for one session. The harness keeps its hosts in memory, so what they receive is told to it. */
async function server(session: unknown): Promise<Server> {
  let asking = session;
  const harness = vmHarness();
  const receiving = new Set<string>();
  harness.hosts.setCredentialGate({
    writing: (scopes, work) => credentials.service.writing(scopes, work),
    carrying: (...asked) => credentials.service.carrying(...asked),
    judgeTags: (...asked) => credentials.service.judgeTags(...asked),
    settled: async () => undefined,
    receives: async (_scope, hostId) => receiving.has(hostId) || (await harness.hosts.get(ORG, hostId)).tags.includes("vault"),
  });
  const providerId = (await harness.providers.create(ORG, providerInput(), true)).id;
  const services = new ServiceRegistry();
  const audits: unknown[] = [];
  services.register(PDMUX, {
    auth: { requireSession: async () => asking },
    database: { assertReady: () => undefined },
    hosts: harness.hosts,
    audit: { recordRequest: async (action: string, _request: Request, _session: unknown, target: { metadata?: unknown }) => { audits.push([action, target.metadata]); } },
  } as unknown as PdmuxServices);
  const { providers, machines, operations, lifecycle } = harness;
  services.register(VM, { providers, machines, operations, lifecycle });
  const app = new Elysia()
    .onError(({ error, set }) => {
      if (!(error instanceof AppException)) throw error;
      set.status = error.statusCode;
      return { code: error.code };
    })
    .use(vmHttpPlugin({ services } as AppContext));
  return {
    harness, providerId, receiving, audits,
    ask: async (path, body = {}, method = "POST", as = session) => {
      asking = as;
      const response = await app.handle(new Request(`http://pdmux.test${path}`, {
        method, headers: { "content-type": "application/json" }, body: JSON.stringify(path === "/vm/machines" ? { providerId, label: "Build box", idempotencyKey: "create-key-1", ...(body as object) } : body),
      }));
      return { status: response.status, ...(await response.json() as Omit<Answer, "status">) };
    },
  };
}

describe("a machine and the credentials its tags carry", () => {
  it("[TC-PDHOST-094] a key and MCP cannot make one with such a tag, and no machine or host is left; the administrator can", async () => {
    const asKey = await server(key);
    expect(await asKey.ask("/vm/machines", { tags: ["vault"] })).toEqual({ status: 403, code: "TAG_GRANTS_CREDENTIALS" });
    const { providers, machines, operations, lifecycle } = asKey.harness;
    const tools = new VmFleetTools({ providers, machines, operations, lifecycle }, asKey.harness.hosts);
    const refused = await refusal(tools.create(ORG, { label: "Second", tags: ["vault"], idempotencyKey: "create-key-2" }, { id: "u-admin", name: "MCP" }));
    expect(refused.code).toBe("TAG_GRANTS_CREDENTIALS");
    expect([await asKey.harness.hostRows.find(), await asKey.harness.machineRows.find()]).toEqual([[], []]);
    // Without the tag it is made as before.
    expect((await asKey.ask("/vm/machines", { tags: ["free"] })).status).toBe(202);
    await asKey.harness.operations.settled();

    const asPerson = await server(person);
    expect((await asPerson.ask("/vm/machines", { tags: ["vault"] })).status).toBe(202);
    await asPerson.harness.operations.settled();
    expect(asPerson.audits).toMatchObject([["vm.create.request", { tags: ["vault"] }]]);
  });

  it("[TC-PDHOST-095] a new code for a machine that receives one is asked for only by the administrator", async () => {
    // Past the check the machine's own state decides: it has enrolled, so there is nothing to repeat.
    for (const [session, expected] of [[key, "HOST_HOLDS_CREDENTIALS"], [person, "VM_ACTION_NOT_AVAILABLE"], [null, "HOST_HOLDS_CREDENTIALS"]] as const) {
      const { harness, receiving, ask } = await server(person);
      const { hostId = "" } = await ask("/vm/machines");
      await harness.operations.settled();
      receiving.add(hostId);
      const actor = { id: "u-admin", name: "Admin", ...(session ? { granter: granterOf(session) } : {}) };
      expect((await refusal(harness.lifecycle.reenroll(ORG, hostId, actor))).code).toBe(expected);
    }
  });

  it("[TC-PDHOST-095] the code itself, made in the background, is not refused again", async () => {
    const host = await credentials.host(["vault"]);
    const enrollments = new AgentEnrollmentsService(credentials.db.getRepository(AgentEnrollment), credentials.hosts, {} as AgentTokensService);
    expect((await refusal(enrollments.create(ORG, host, null, null, NOBODY))).code).toBe("HOST_HOLDS_CREDENTIALS");
    expect((await refusal(enrollments.create(ORG, host, null))).code).toBe("HOST_HOLDS_CREDENTIALS");
    expect((await enrollments.create(ORG, host, null, null, JUDGED_EARLIER)).status).toBe("live");
    expect((await machineEnrollment(enrollments).mint(ORG, host, null)).code).toBeTruthy();
  });
});

describe("a provider whose settings no administrator confirmed", () => {
  const PATH = (at: Server): string => `/vm/providers/${at.providerId}`;
  const row = async (at: Server) => (await at.harness.providerRows.find())[0]!;
  const seen = async (at: Server): Promise<string> => (await at.harness.providers.get(ORG, at.providerId)).settingsKey;
  const firmware = (at: Server): unknown[] => at.harness.driver.configured.flatMap(({ settings }) => (settings.firmware ? [settings.firmware.sku] : []));
  const make = (at: Server, name: string, tags: string[], as: unknown = person): Promise<Answer> => at.ask("/vm/machines", { label: name, tags, idempotencyKey: `create-${name}` }, "POST", as);
  /** Every setting that decides what a new host becomes and to whom it gives its code. */
  const DECIDING: [string, Record<string, unknown>][] = [
    ["enrollUrl", { enrollUrl: "https://elsewhere.example.test" }], ["baseUrl", { baseUrl: "https://other.example.test:8006" }],
    ["tokenId", { tokenId: "other@pve!token" }], ["tokenSecret", { tokenSecret: "another-secret" }],
    ["template", { defaultTemplateNode: "n1", defaultTemplateVmid: 9002 }], ["no template", { defaultTemplateNode: null, defaultTemplateVmid: null }],
  ];

  it("[TC-PDHOST-122] makes no machine that would receive credentials after a key wrote where it comes from or reports to", async () => {
    for (const [name, patch] of DECIDING) {
      const at = await server(person);
      // A key cannot confirm, whatever it sends.
      expect(await at.ask(PATH(at), { ...patch, confirms: await seen(at) }, "PATCH", key)).toMatchObject({ status: 200, confirmed: false });
      const calls = at.harness.driver.calls.length;
      expect([name, await make(at, "carries", ["vault"])]).toEqual([name, { status: 409, code: "VM_PROVIDER_UNCONFIRMED" }]);
      expect([at.harness.driver.calls.length, await at.harness.hostRows.find()]).toEqual([calls, []]);
      // Without such a tag nothing is different, for the key as well.
      if (name === "no template") continue;
      expect([name, (await make(at, "plain", ["free"], key)).status]).toEqual([name, 202]);
      expect((await make(at, "carries", ["vault"], key)).code).toBe("TAG_GRANTS_CREDENTIALS");
      await at.harness.operations.settled();
    }
  });

  it("[TC-PDHOST-122] a CA is one of these settings too", async () => {
    const at = await server(person);
    const stored = await row(at);
    expect(isConfirmed(stored)).toBe(true);
    expect(isConfirmed({ ...stored, config: { ...stored.config, caCertificate: "another" } })).toBe(false);
  });

  it("[TC-PDHOST-122] stays confirmed when a key writes anything else, or the same again", async () => {
    const at = await server(person);
    expect(await at.ask(PATH(at), { name: "renamed", defaultCores: 4, defaultPool: null, enrollUrl: null }, "PATCH", key)).toMatchObject({ status: 200, confirmed: true });
    expect((await make(at, "carries", ["vault"])).status).toBe(202);
    await at.harness.operations.settled();
    expect(firmware(at)).toEqual([SERVER_URL]);
  });

  it("[TC-PDHOST-122] is confirmed by an administrator who saves it as it was shown, and by no save of anything else", async () => {
    const at = await server(person);
    const before = await seen(at);
    await at.ask(PATH(at), { enrollUrl: "https://elsewhere.example.test" }, "PATCH", key);
    // The page was opened before the key wrote: what it does not show would be confirmed unseen.
    expect(await at.ask(PATH(at), { enrollUrl: null, confirms: before }, "PATCH")).toEqual({ status: 409, code: "VM_PROVIDER_CHANGED" });
    // Without the word for what was shown, a save confirms nothing.
    expect(await at.ask(PATH(at), { name: "renamed" }, "PATCH")).toMatchObject({ status: 200, confirmed: false });
    expect(await at.ask(PATH(at), { enrollUrl: "https://inside.example.test", confirms: await seen(at) }, "PATCH")).toMatchObject({ status: 200, confirmed: true });
    expect(at.audits.at(-1)).toEqual(["vm.provider.update", { fields: ["enrollUrl"], confirmed: true }]);
    expect((await make(at, "carries", ["vault"])).status).toBe(202);
    await at.harness.operations.settled();
    expect(firmware(at)).toEqual(["https://inside.example.test"]);
  });

  it("[TC-PDHOST-122] from before there was a confirmation, or made by a key, is not confirmed; made by an administrator it is", async () => {
    const at = await server(person);
    await at.harness.providerRows.update({ id: at.providerId }, { confirmedSettings: null });
    expect((await make(at, "carries", ["vault"])).code).toBe("VM_PROVIDER_UNCONFIRMED");
    const { kind, baseUrl, tokenId, tokenSecret } = providerInput();
    for (const [name, as] of [["by-key", key], ["by-person", person]] as const) {
      expect(await at.ask("/vm/providers", { kind, name, baseUrl, tokenId, tokenSecret }, "POST", as)).toMatchObject({ status: 201, confirmed: as === person });
    }
  });

  it("[TC-PDHOST-122] a machine under way gets no code when the provider or its tags changed meanwhile, and is tried again once it is confirmed", async () => {
    // Asked for with the tag, and then the key writes; or asked for by the key without it, and then it gets the tag.
    for (const tagged of [true, false]) {
      const at = await server(person);
      const { driver, operations, hosts, enrollment } = at.harness;
      let write: () => Promise<unknown> = async () => undefined;
      const clone = driver.clone.bind(driver);
      driver.clone = async (request) => { const task = await clone(request); await write(); return task; };
      if (!tagged) await at.ask(PATH(at), { enrollUrl: "https://elsewhere.example.test" }, "PATCH", key);
      write = tagged
        ? () => at.ask(PATH(at), { enrollUrl: "https://elsewhere.example.test" }, "PATCH", key)
        : async () => hosts.update(ORG, (await at.harness.hostRows.find())[0]!.id, { tags: ["vault"] }, { granter: JUDGED_EARLIER });
      const { hostId = "" } = await make(at, "machine", tagged ? ["vault"] : [], tagged ? person : key);
      await operations.settled();
      expect([firmware(at), enrollment.minted]).toEqual([[], []]);
      expect((await hosts.getView(ORG, hostId)).vm).toMatchObject({ error: { code: "VM_PROVIDER_UNCONFIRMED" }, available: { enroll: true } });
      const again = (): Promise<unknown> => at.harness.lifecycle.reenroll(ORG, hostId, { id: "u1", name: "Alice", granter: granterOf(person) });
      expect((await refusal(again())).code).toBe("VM_PROVIDER_UNCONFIRMED");
      await at.ask(PATH(at), { enrollUrl: null, confirms: await seen(at) }, "PATCH");
      await again();
      await operations.settled();
      expect([firmware(at), enrollment.minted.length, (await hosts.getView(ORG, hostId)).vm?.error]).toEqual([[SERVER_URL], 1, null]);
    }
  });
});
