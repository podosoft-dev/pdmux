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
import type { KeyPermissionsService } from "../key-permissions/key-permissions.service";
import { ApiFleetGateway } from "../mcp/fleet-gateway";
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

/** `hosts:credentials` for the key named `credentials`, and a refusal that names it for any other. */
const PERMITTED: KeyPermissionsService["require"] = async (asked, permission, { code, message, status }) => {
  if (asked.name !== "credentials" || permission !== "hosts:credentials") throw new AppException(code, `${message} (missing permission: ${permission})`, status, { permission });
  return { id: "held", name: permission, givenAt: new Date(0), expiresAt: new Date(0) } as never;
};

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
    judgeHandOut: async (scope, hostId, granter) => {
      if (!granter.mayGrant(scope)) await harness.lifecycle.assertConfirmedMachines(scope, [hostId]);
      granter.shown?.([{ change: "receives", hostId, label: "Build box", credentialId: "c1", name: "gh" }], null);
    },
  });
  const providerId = (await harness.providers.create(ORG, providerInput(), true)).id;
  const services = new ServiceRegistry();
  const audits: unknown[] = [];
  services.register(PDMUX, {
    auth: { requireSession: async () => asking },
    database: { assertReady: () => undefined },
    hosts: harness.hosts,
    // What the check of extra permissions answers is told by the key's name.
    keyPermissions: { require: PERMITTED },
    access: { host: async () => ({ via: "home", homeScope: ORG }) },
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

describe("a key with hosts:credentials and the machines of a provider", () => {
  const may = { ...(key as object), apiKey: { keyId: "k2", name: "credentials", tier: "admin" } };
  const used = { permission: { id: "held", name: "hosts:credentials" } };
  const guarded = async (): Promise<Server> => {
    const at = await server(person);
    credentials.service.setMachineGuard((scope, hostIds) => at.harness.lifecycle.assertConfirmedMachines(scope, hostIds));
    return at;
  };
  const machine = (at: Server, name: string, more: object, as: unknown = may): Promise<Answer> => at.ask("/vm/machines", { label: name, idempotencyKey: `create-${name}`, ...more }, "POST", as);

  it("[TC-PDMCP-473] makes one with such a tag and enrolls it again, recorded with the permission; without it neither", async () => {
    const at = await guarded();
    expect(await machine(at, "refused", { tags: ["vault"] }, key)).toEqual({ status: 403, code: "TAG_GRANTS_CREDENTIALS" });
    at.harness.enrollment.autoEnroll = false;
    const { status, hostId = "" } = await machine(at, "carries", { tags: ["vault"] });
    expect(status).toBe(202);
    await at.harness.operations.settled();
    expect(at.audits.at(-1)).toEqual(["vm.create.request", expect.objectContaining({ tags: ["vault"], ...used })]);
    at.harness.enrollment.autoEnroll = true;
    expect(await at.ask(`/hosts/${hostId}/vm/enroll`, {}, "POST", key)).toEqual({ status: 403, code: "HOST_HOLDS_CREDENTIALS" });
    expect((await at.ask(`/hosts/${hostId}/vm/enroll`, {}, "POST", may)).status).toBe(202);
    await at.harness.operations.settled();
    expect(at.audits.at(-1)).toEqual(["vm.enroll.request", expect.objectContaining(used)]);
  });

  it("[TC-PDMCP-473] confirms no provider, and does not get round that by another template or by the tag afterwards", async () => {
    const at = await guarded();
    const path = `/vm/providers/${at.providerId}`;
    // Another template than the confirmed one: only a person may choose it for such a machine.
    expect((await machine(at, "other-template", { tags: ["vault"], templateNode: "n1", templateVmid: 9002 })).code).toBe("VM_PROVIDER_UNCONFIRMED");
    expect((await machine(at, "same-template", { tags: ["vault"], templateNode: "n1", templateVmid: 9001 })).status).toBe(202);
    await at.harness.operations.settled();
    // Made without a credential, then given one: on the host itself, as a tag and as a target.
    const guard = (hostId: string): Promise<unknown> => at.harness.lifecycle.assertConfirmedMachines(ORG, [hostId]);
    const { hostId: odd = "" } = await machine(at, "odd", { templateNode: "n1", templateVmid: 9002 });
    await at.harness.operations.settled();
    expect((await refusal(guard(odd))).code).toBe("VM_PROVIDER_UNCONFIRMED");
    const { hostId: plain = "" } = await machine(at, "plain", {});
    await at.harness.operations.settled();
    await guard(plain);
    const changed = await at.ask(path, { enrollUrl: "https://elsewhere.example.test" }, "PATCH", may);
    expect(changed).toMatchObject({ status: 200, confirmed: false });
    expect(await at.ask(path, { confirms: changed.settingsKey }, "PATCH", may)).toMatchObject({ status: 200, confirmed: false });
    expect((await refusal(guard(plain))).code).toBe("VM_PROVIDER_UNCONFIRMED");
    expect((await machine(at, "carries", { tags: ["vault"] })).code).toBe("VM_PROVIDER_UNCONFIRMED");
  });

  it("[TC-PDMCP-473] the service asks that guard for a tag and for a target of a key, and not for a person's", async () => {
    const host = await credentials.host(["other"]);
    const id = (await credentials.service.list(ORG)).credentials[0]?.id ?? "";
    const asked: string[][] = [];
    credentials.service.setMachineGuard(async (_scope, hostIds) => { asked.push([...hostIds]); throw new AppException("VM_PROVIDER_UNCONFIRMED", "no", 409); });
    const granter = granterOf(may as never, { require: PERMITTED });
    expect((await refusal(credentials.hosts.update(ORG, host, { tags: ["vault"] }, { granter }))).code).toBe("VM_PROVIDER_UNCONFIRMED");
    expect((await refusal(credentials.service.update(ORG, id, { targets: [{ hostId: host }] }, granter))).code).toBe("VM_PROVIDER_UNCONFIRMED");
    expect(asked).toEqual([[host], [host]]);
    expect((await credentials.hosts.get(ORG, host)).tags).toEqual(["other"]);
    await credentials.hosts.update(ORG, host, { tags: ["vault"] }, { granter: granterOf(person as never) });
    expect(asked).toHaveLength(2);
  });

  it("[TC-PDMCP-480] the settings it was made with count, also after they were put back, and those of every step", async () => {
    const at = await guarded();
    const path = `/vm/providers/${at.providerId}`;
    const guard = async (hostId = ""): Promise<string> => at.harness.lifecycle.assertConfirmedMachines(ORG, [hostId]).then(() => "passes", (error: AppException) => error.code);
    const elsewhere = { enrollUrl: "https://elsewhere.example.test" };
    const { hostId: before } = await machine(at, "before", {});
    await at.harness.operations.settled();
    await at.ask(path, elsewhere, "PATCH", may);
    const { hostId: during } = await machine(at, "during", {});
    await at.harness.operations.settled();
    // The same settings again are the confirmed ones, for a machine made with them.
    expect(await at.ask(path, { enrollUrl: null }, "PATCH", may)).toMatchObject({ status: 200, confirmed: true });
    expect([await guard(before), await guard(during)]).toEqual(["passes", "VM_PROVIDER_UNCONFIRMED"]);

    const { driver } = at.harness;
    const clone = driver.clone.bind(driver);
    driver.clone = async (request) => { const task = await clone(request); await at.ask(path, elsewhere, "PATCH", may); return task; };
    const { hostId: under } = await machine(at, "under-way", {});
    await at.harness.operations.settled();
    await at.ask(path, { enrollUrl: null }, "PATCH", may);
    expect([await guard(before), await guard(under)]).toEqual(["passes", "VM_PROVIDER_UNCONFIRMED"]);
  });

  it("[TC-PDMCP-480] is judged between the write of its host and that of its machine, and its tags once more with that of its host", async () => {
    const at = await guarded();
    const { hosts, driver, lifecycle } = at.harness;
    await at.ask(`/vm/providers/${at.providerId}`, { enrollUrl: "https://elsewhere.example.test" }, "PATCH", may);
    const create = hosts.create.bind(hosts);
    let between = "";
    let rows = -1;
    hosts.create = async (...asked) => {
      const host = await create(...asked);
      rows = (await at.harness.machineRows.find()).length;
      between = (await refusal(lifecycle.assertConfirmedMachines(ORG, [host.id]))).code;
      return host;
    };
    expect((await machine(at, "between", {})).status).toBe(202);
    expect([rows, between]).toEqual([0, "VM_PROVIDER_UNCONFIRMED"]);
    await at.harness.operations.settled();

    // The tag carries nothing when the machine is asked for, and a credential by the time a place for it was found.
    const id = (await credentials.service.list(ORG)).credentials[0]?.id ?? "";
    const discover = driver.discover.bind(driver);
    driver.discover = async () => { await credentials.service.update(ORG, id, { targets: [{ tag: "late" }] }); return discover(); };
    const left = (await at.harness.hostRows.find()).length;
    expect(await machine(at, "late", { tags: ["late"] })).toMatchObject({ status: 409, code: "VM_PROVIDER_UNCONFIRMED" });
    expect(await at.harness.hostRows.find()).toHaveLength(left);
  });

  /** The administrator saves the provider with this default template (`null`: none), which confirms it. */
  const defaultTemplate = async (at: Server, vmid: number | null): Promise<void> => {
    const confirms = (await at.harness.providers.get(ORG, at.providerId)).settingsKey;
    const body = { defaultTemplateNode: vmid ? "n1" : null, defaultTemplateVmid: vmid, confirms };
    expect(await at.ask(`/vm/providers/${at.providerId}`, body, "PATCH", person)).toMatchObject({ status: 200, confirmed: true });
  };
  const made = async (at: Server, name: string, more: object = {}): Promise<string> => {
    const { hostId = "" } = await machine(at, name, more);
    await at.harness.operations.settled();
    return hostId;
  };
  const judged = (at: Server, ...hostIds: string[]): Promise<unknown> =>
    at.harness.lifecycle.assertConfirmedMachines(ORG, hostIds).then(() => "passes", ({ code, details }: AppException) => ({ code, details }));
  const refused = (hostId: string): object => ({ code: "VM_PROVIDER_UNCONFIRMED", details: { provider: "lab", hostId } });
  const ODD = { templateNode: "n1", templateVmid: 9002 };
  const ELSEWHERE = { enrollUrl: "https://elsewhere.example.test" };

  it("[TC-PDMCP-484] keeps one that was made as confirmed, after the default template moved or went", async () => {
    const at = await guarded();
    at.harness.driver.templates = [{ ref: { node: "n1", vmid: 9001 }, name: "base", tags: ["pdmux-template"] }];
    at.harness.enrollment.autoEnroll = false;
    const before = await made(at, "before", { tags: ["vault"] });
    for (const vmid of [9002, null]) {
      await defaultTemplate(at, vmid);
      expect([vmid, await judged(at, before)]).toEqual([vmid, "passes"]);
    }
    // Made while the provider had no default, from the one the platform tags; then there is one.
    const untold = await made(at, "untold");
    await defaultTemplate(at, 9002);
    expect(await judged(at, before, untold)).toBe("passes");
    // A new code for it is the key's to ask for as well.
    at.harness.enrollment.autoEnroll = true;
    expect((await at.ask(`/hosts/${before}/vm/enroll`, {}, "POST", may)).status).toBe(202);
    await at.harness.operations.settled();
  });

  it("[TC-PDMCP-485] refuses one that was not made as confirmed, also once its settings are the confirmed ones", async () => {
    const at = await guarded();
    const path = `/vm/providers/${at.providerId}`;
    // From another template than the default, and from the default while a key had written where it reports to.
    const other = await made(at, "other", ODD);
    await at.ask(path, ELSEWHERE, "PATCH", may);
    const during = await made(at, "during");
    await at.ask(path, { enrollUrl: null }, "PATCH", may);
    expect(await judged(at, during)).toEqual(refused(during));
    await defaultTemplate(at, 9002);
    expect(await judged(at, other)).toEqual(refused(other));
  });

  it("[TC-PDMCP-486] judges one from before this was noted by the default template of today", async () => {
    const at = await guarded();
    const old = await made(at, "old");
    await at.harness.machineRows.update({ hostId: old }, { spec: { template: "n1/9001" } });
    expect(await judged(at, old)).toBe("passes");
    for (const vmid of [9002, null]) {
      await defaultTemplate(at, vmid);
      expect([vmid, await judged(at, old)]).toEqual([vmid, refused(old)]);
    }
  });

  it("[TC-PDMCP-488] names only a machine that was asked about, and none for one still to be made", async () => {
    const at = await guarded();
    const fine = await made(at, "fine");
    const one = await made(at, "one", ODD);
    const two = await made(at, "two", ODD);
    expect(await judged(at, fine)).toBe("passes");
    expect([await judged(at, fine, two), await judged(at, one, fine)]).toEqual([refused(two), refused(one)]);
    // Nobody confirmed the provider any more: every machine of it is refused, by name.
    await at.ask(`/vm/providers/${at.providerId}`, ELSEWHERE, "PATCH", may);
    expect(await judged(at, fine)).toEqual(refused(fine));
    await at.ask(`/vm/providers/${at.providerId}`, { enrollUrl: null }, "PATCH", may);
    const input = { providerId: at.providerId, label: "new", template: { node: "n1", vmid: 9002 }, cores: null, memoryMb: null, tags: ["vault"], idempotencyKey: "create-new" };
    const plan = await refusal(at.harness.lifecycle.createPlan(ORG, input, granterOf(may as never, { require: PERMITTED })));
    // The helper's `text` ends with the details, so a host named there would show.
    expect([plan.code, plan.text]).toEqual(["VM_PROVIDER_UNCONFIRMED", expect.stringContaining('default template {"provider":"lab"}')]);
  });

  it("[TC-PDMCP-474] over MCP it is shown what a machine gets, and nothing is made or enrolled until confirm", async () => {
    const at = await guarded();
    const { providers, machines, operations, lifecycle } = at.harness;
    const gateway = new ApiFleetGateway({ organizationId: ORG, userId: "u-admin", tier: "admin", effectiveTier: "admin", keyId: "k2", keyName: "credentials" } as never, {
      hosts: at.harness.hosts, vm: new VmFleetTools({ providers, machines, operations, lifecycle }, at.harness.hosts), enrollments: { current: async () => null },
      allowed: (permission: "hosts:credentials", refused: never) => PERMITTED({ keyId: "k2", name: "credentials", userId: "u-admin", tier: "admin" }, permission, refused),
      audit: (entry: unknown) => { at.audits.push(entry); }, origin: "https://pdmux.example.test", scopeLabel: "lab",
    } as never);
    const asked = { label: "by-mcp", tags: ["vault"], idempotencyKey: "create-by-mcp" };
    const plan = await gateway.vmCreatePlan(asked);
    // Read first: a matcher that holds takes the place of what it matched.
    const shown = String(plan?.retryWith.shown);
    expect(plan).toMatchObject({ willDestroy: [{ label: "by-mcp", note: expect.stringContaining('"gh"') }], retryWith: { ...asked, confirm: true, shown: expect.stringMatching(/^[0-9a-f]{32}$/) } });
    expect(await at.harness.hostRows.find()).toEqual([]);
    expect((await refusal(gateway.vmCreate(asked))).code).toBe("CREDENTIAL_PLAN_CHANGED");
    expect(await at.harness.hostRows.find()).toEqual([]);
    at.harness.enrollment.autoEnroll = false;
    const { hostId } = await gateway.vmCreate(asked, shown) as { hostId: string };
    await operations.settled();
    expect(at.audits.at(-1)).toMatchObject({ tool: "vm_create", metadata: { confirmed: true, ...used } });
    // A plan refuses what the call itself would: the name is taken by now, and an id of the provider is no template.
    expect((await refusal(gateway.vmCreatePlan({ ...asked, idempotencyKey: "create-by-mcp-2" }))).code).toBe("HOST_LABEL_TAKEN");
    expect(await gateway.vmCreatePlan(asked)).toBeNull();
    const enroll = await gateway.hostSetup.vmEnrollPlan(hostId);
    expect(enroll.willDestroy).toContainEqual(expect.objectContaining({ id: hostId, note: expect.stringContaining('"gh"') }));
    const minted = at.harness.enrollment.minted.length;
    expect((await refusal(gateway.hostSetup.vmEnroll(hostId))).code).toBe("CREDENTIAL_PLAN_CHANGED");
    await gateway.hostSetup.vmEnroll(hostId, String(enroll.retryWith.shown));
    await operations.settled();
    expect(at.harness.enrollment.minted).toHaveLength(minted + 1);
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
    ["enrollUrl", { enrollUrl: "https://elsewhere.example.test" }], ["baseUrl", { baseUrl: "https://other.example.test:8006", tokenSecret: "for-the-other" }],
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

  it("[TC-PDMCP-202] moves to no other address with the stored secret, for a person as for a key, and sends nothing there", async () => {
    const at = await server(person);
    const before = structuredClone(await row(at));
    const calls = at.harness.factorySecrets.length;
    for (const as of [person, key]) {
      for (const patch of [{ baseUrl: "https://other.example.test:8006" }, { baseUrl: "https://other.example.test:8006", tokenSecret: "" }]) {
        const answer = await at.ask(PATH(at), { ...patch, confirms: await seen(at) }, "PATCH", as);
        expect([patch, answer.status, answer.code]).toEqual([patch, 400, "VM_PROVIDER_SECRET_REQUIRED"]);
      }
    }
    expect(at.harness.factorySecrets.length).toBe(calls);
    expect(await row(at)).toEqual(before);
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
