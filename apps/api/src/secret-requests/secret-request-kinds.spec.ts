import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { DataSource } from "typeorm";

import { createAppDataSource } from "../database/app-data-source";
import { APP_ENTITIES } from "../database/entities";
import { BunSqliteDatabaseAdapter } from "../database/sqlite-driver";
import { credentialsHarness, ORG, OTHER_ORG, type CredentialsHarness } from "../host-credentials/host-credentials.fixture";
import { HostCredentialStateRow } from "../host-credentials/host-credential.entity";
import { CLOUDFLARE_CHOICE } from "../integrations/cloudflare-answers.fixture";
import { JUDGED_EARLIER } from "../fleet/credential-grant";
import { HostConnector } from "../integrations/host-connector.entity";
import { Workflow } from "../workflows/workflow.entity";
import { HostCredentialPlace } from "./host-credential";
import { CF_TOKEN, cloudflareBench, kindCases, webhookBench } from "./secret-request-kinds.cases.fixture";
import { hooked, kindBench, OWNER } from "./secret-request-kinds.fixture";
import { SecretRequest } from "./secret-request.entity";
import { codeOf } from "./secret-requests.fixture";

let db: DataSource;
beforeEach(async () => {
  process.env.BETTER_AUTH_SECRET ??= "secret-requests-test-secret-of-at-least-32";
  db = createAppDataSource({ type: "better-sqlite3", driver: BunSqliteDatabaseAdapter, database: ":memory:", entities: APP_ENTITIES, synchronize: true });
  await db.initialize();
});
afterEach(async () => { await db.destroy(); });

describe("further kinds of secret requests on SQLite", () => {
  kindCases(() => db);
});

describe("a new address for a workflow's webhook", () => {
  it("[TC-PDMCP-556] changes when the person presses and not before, and is shown in that one answer", async () => {
    const at = webhookBench(db);
    const workflow = await at.workflow({ signature: true });
    const old = await at.service.rotateWebhook(at.org, workflow, { ...OWNER, viaKey: { id: "key-1", name: "deploy" } });
    const id = await at.ask(workflow);
    const view = await at.view(id);
    expect(view).toMatchObject({
      kind: "workflow-webhook", state: "waiting", address: null, addressCheck: "unknown", target: { type: "workflow", id: workflow, name: "Deploy" }, replaces: true, fields: [],
      detail: { kind: "workflow-webhook", workflow: { enabled: true, signature: true } },
    });
    // The old one listens: it is unsigned here, and refused for that alone.
    expect(await at.deliver(old.url)).toBe("WEBHOOK_SIGNATURE_INVALID");
    for (const values of [{ value: "x" }, { url: old.url }]) expect(await at.tried(id, values as never)).toBe("VALIDATION_ERROR");
    expect(await at.deliver(old.url)).toBe("WEBHOOK_SIGNATURE_INVALID");

    const { webhook, ...said } = await at.send(id);
    expect(said).toEqual({ id, state: "stored", replaced: true, storedAt: new Date(at.set.now).toISOString() });
    expect([webhook!.url, webhook!.secret]).toEqual([expect.stringMatching(/^\/api\/workflows\/hooks\/[\w-]{43}$/), expect.stringMatching(/^[\w-]{43}$/)]);
    expect([await at.deliver(old.url), await at.deliver(webhook!.url)]).toEqual(["WEBHOOK_NOT_FOUND", "WEBHOOK_SIGNATURE_INVALID"]);
    // The key never learns the address, so what is sent to it is not the key's.
    expect((await db.getRepository(Workflow).findOneByOrFail({ id: workflow })).webhookKeyId).toBeNull();

    // Pressed again, it is not told once more, and it still works.
    const again = await at.send(id).then(() => null, (error: unknown) => error);
    expect(again).toMatchObject({ code: "SECRET_REQUEST_CLOSED", details: { state: "stored" } });
    const token = webhook!.url.split("/").at(-1)!;
    const later = JSON.stringify([again, await at.view(id), await at.replicas[0].status(at.key(), id)]);
    for (const secret of [token, webhook!.secret!]) expect([later.includes(secret), await at.kept(secret)]).toEqual([false, false]);
    expect(await at.deliver(webhook!.url)).toBe("WEBHOOK_SIGNATURE_INVALID");
    expect(at.audited.map(({ action, metadata }) => [action, metadata.code ?? metadata.signed])).toEqual([
      ["secret-request.refuse", "VALIDATION_ERROR"], ["secret-request.refuse", "VALIDATION_ERROR"], ["secret-request.store", true], ["secret-request.refuse", "SECRET_REQUEST_CLOSED"],
    ]);
  });

  it("[TC-PDMCP-556] an answer that was lost is made up for by asking again, which ends the address nobody saw", async () => {
    const at = webhookBench(db);
    const workflow = await at.workflow();
    const lost = (await at.send(await at.ask(workflow))).webhook!;
    // What the page still says of it: which workflow it was, and that an address was made.
    const second = await at.ask(workflow);
    expect(await at.view(second)).toMatchObject({ state: "waiting", replaces: true });
    const seen = (await at.send(second)).webhook!;
    expect([seen.secret, await at.deliver(lost.url), await at.deliver(seen.url)]).toEqual([null, "WEBHOOK_NOT_FOUND", "ok"]);
    expect(at.started).toEqual([{ workflowId: workflow, startedViaKeyId: null }]);
  });

  it("[TC-PDMCP-556] an address that cannot be written leaves the old one and the request", async () => {
    const at = webhookBench(db);
    const workflow = await at.workflow();
    const old = await at.service.rotateWebhook(at.org, workflow, OWNER);
    const id = await at.ask(workflow);
    await db.query(`CREATE TRIGGER broken BEFORE UPDATE ON secret_requests BEGIN SELECT RAISE(ABORT, 'the words of the database'); END`);
    expect(await at.tried(id)).toBe("INTERNAL_ERROR");
    await db.query("DROP TRIGGER broken");
    expect([await at.state(id), await at.deliver(old.url)]).toEqual(["waiting", "ok"]);
    expect(await at.tried(id)).toBe("ok");
  });

  it("[TC-PDMCP-557] is asked for by the workflow's id in the key's own organization, and nothing beside it", async () => {
    const at = webhookBench(db);
    const [workflow, manual] = [await at.workflow(), (await at.service.create(at.org, OWNER, hooked({}, "trigger.manual"))).id];
    const elsewhere = (await at.service.create("org-elsewhere", OWNER, hooked())).id;
    for (const [target, settings, code] of [
      [undefined, {}, "VALIDATION_ERROR"], ["Deploy", {}, "VALIDATION_ERROR"], [workflow, { url: "https://a.example" }, "VALIDATION_ERROR"],
      [manual, {}, "WORKFLOW_NOT_WEBHOOK"], [elsewhere, {}, "WORKFLOW_NOT_WEBHOOK"], [crypto.randomUUID(), {}, "WORKFLOW_NOT_WEBHOOK"],
    ] as const) expect([target, await codeOf(at.ask(target, settings))]).toEqual([target, code]);
    // One without an address yet gets its first.
    const id = await at.ask(workflow);
    expect(await at.view(id)).toMatchObject({ replaces: false, detail: { workflow: { signature: false } } });
    // Who may no longer edit it makes none, and neither does a key that stopped working.
    for (const turned of ["mayManage", "keyWorks"] as const) {
      at.set[turned] = false;
      expect([turned, await at.tried(id)]).toEqual([turned, turned === "mayManage" ? "FLEET_ADMIN_REQUIRED" : "SECRET_REQUEST_CLOSED key-unusable"]);
      at.set[turned] = true;
      // The same, lost while the press was on its way.
      at.set.between = async () => { at.set.between = async () => undefined; at.set[turned] = false; };
      expect([turned, await at.tried(id)]).toEqual([turned, "SECRET_REQUEST_CLOSED key-unusable"]);
      at.set[turned] = true;
    }
    expect((await db.getRepository(Workflow).findOneByOrFail({ id: workflow })).webhookTokenHash).toBeNull();
    expect((await at.send(id)).replaced).toBe(false);
  });

  it("[TC-PDMCP-556] the same failure five times leaves one waiting request and the old address", async () => {
    const at = webhookBench(db);
    const workflow = await at.workflow();
    const old = await at.service.rotateWebhook(at.org, workflow, OWNER);
    for (let nth = 0; nth < 5; nth += 1) {
      const id = await at.ask(workflow);
      at.set.between = async () => { throw new Error("the server went away"); };
      expect(await at.tried(id)).toBe("INTERNAL_ERROR");
    }
    expect([await db.getRepository(SecretRequest).count(), await at.waiting(), await at.deliver(old.url)]).toEqual([5, 1, "ok"]);
  });
});

describe("Cloudflare's token", () => {
  const all = { apiToken: CF_TOKEN, ...CLOUDFLARE_CHOICE };

  it("[TC-PDMCP-553] the person enters it, picks a domain and a policy with it, and only then it is stored", async () => {
    const at = cloudflareBench(db);
    for (const [target, settings] of [["cloudflare", {}], [undefined, { baseDomain: "apps.example.com" }], [undefined, { apiToken: CF_TOKEN }]] as const) {
      const failure = await at.ask(target, settings).then(() => null, (error: unknown) => error);
      expect([failure, JSON.stringify([String(failure), failure]).includes(CF_TOKEN)]).toMatchObject([{ code: "VALIDATION_ERROR" }, false]);
    }
    const id = await at.ask();
    expect(await at.view(id)).toMatchObject({
      state: "waiting", address: "https://api.cloudflare.com/client/v4", addressCheck: "official", target: { type: "integration", id: null, name: "cloudflare" }, replaces: false,
      fields: [{ name: "apiToken" }, { name: "zoneId" }, { name: "baseDomain" }, { name: "accessPolicyId" }], detail: { kind: "cloudflare-token", connection: null },
    });
    expect(at.heard).toEqual([]);

    // A wrong token, and one that no header carries.
    expect(await codeOf(at.choices(id, { apiToken: "cf_tk-wrong" }))).toBe("CLOUDFLARE_REQUEST_FAILED");
    expect(await codeOf(at.choices(id, { apiToken: "two\nlines" }))).toBe("SECRET_VALUE_INVALID line-break");
    expect(await codeOf(at.choices(id, all))).toBe("VALIDATION_ERROR");
    const { zones, policies } = await at.choices(id, { apiToken: ` ${CF_TOKEN} ` });
    expect([zones.map(({ id: zone }) => zone), policies]).toEqual([["zone-1", "zone-2"], [{ id: "policy-1", name: "Team members", accountId: "account-1" }, { id: "policy-2", name: "Everybody else", accountId: "account-2" }]]);
    expect(await at.connections()).toEqual([]);

    // What does not go together is refused as on the settings page, and the request waits on.
    for (const [change, code] of [
      [{ zoneId: "zone-9" }, "CLOUDFLARE_ZONE_INVALID"], [{ baseDomain: "apps.example.org" }, "CLOUDFLARE_DOMAIN_INVALID"], [{ baseDomain: "*.example.com" }, "CLOUDFLARE_DOMAIN_INVALID"],
      [{ accessPolicyId: "policy-2" }, "CLOUDFLARE_POLICY_INVALID"], [{ apiToken: "cf_tk-wrong" }, "CLOUDFLARE_REQUEST_FAILED"], [{ apiToken: " " }, "SECRET_VALUE_INVALID empty"],
    ] as const) expect([change, await at.tried(id, { ...all, ...change })]).toEqual([change, code]);
    expect([await at.state(id), await at.connections()]).toEqual(["waiting", []]);

    expect(await at.send(id, { ...all, baseDomain: " Apps.Example.com " })).toMatchObject({ state: "stored", replaced: false });
    const [connection] = await at.connections();
    expect(connection!.config).toEqual({ accountId: "account-1", zoneId: "zone-1", zoneName: "example.com", baseDomain: "apps.example.com", accessPolicyId: "policy-1", accessPolicyName: "Team members" });
    expect(at.audited.at(-1)).toMatchObject({ action: "secret-request.store", id: connection!.id, metadata: { zone: "example.com", baseDomain: "apps.example.com", replaced: false } });
    expect(await at.view(id)).toMatchObject({ state: "stored", target: { id: connection!.id }, detail: { connection: { baseDomain: "apps.example.com" } } });
    expect([await at.kept(CF_TOKEN), connection!.secret.includes(CF_TOKEN)]).toEqual([false, false]);
    expect(await codeOf(at.choices(id, { apiToken: CF_TOKEN }))).toBe("SECRET_REQUEST_CLOSED stored");
  });

  it("[TC-PDMCP-553] a connection in use keeps its token, on this way as on the settings page", async () => {
    const at = cloudflareBench(db);
    const { baseDomain } = await at.cloudflare.put(at.org, all);
    const id = await at.ask();
    expect(await at.view(id)).toMatchObject({ replaces: true, detail: { connection: { baseDomain } } });
    const [connection] = await at.connections();
    const connector = await db.getRepository(HostConnector).save({ integrationId: connection!.id, organizationId: at.org, hostId: crypto.randomUUID(), provider: "cloudflare", externalId: "tunnel-1", name: "t", secret: "s" });
    expect(await at.tried(id, { ...all, baseDomain: "other.example.com" })).toBe("CLOUDFLARE_IN_USE");
    expect(await codeOf(at.cloudflare.put(at.org, all))).toBe("CLOUDFLARE_IN_USE");
    expect(await codeOf(at.ask())).toBe("CLOUDFLARE_IN_USE");
    await db.getRepository(HostConnector).delete({ id: connector.id });
    expect(await at.send(id, { ...all, baseDomain: "other.example.com" })).toMatchObject({ replaced: true });
    expect((await at.connections()).map(({ id: kept, config }) => [kept, config.baseDomain])).toEqual([[connection!.id, "other.example.com"]]);
  });

  it("[TC-PDMCP-553] the key or the person may lose the right while Cloudflare is asked, and then nothing is stored", async () => {
    const at = cloudflareBench(db);
    const id = await at.ask();
    at.set.between = async () => { at.set.keyWorks = false; };
    expect(await at.tried(id, all)).toBe("SECRET_REQUEST_CLOSED key-unusable");
    expect(await codeOf(at.choices(id, { apiToken: CF_TOKEN }))).toBe("SECRET_REQUEST_CLOSED key-unusable");
    expect(await codeOf(at.replicas[0].choices("u-2", id, { values: { apiToken: CF_TOKEN } }, async () => undefined))).toBe("SECRET_REQUEST_NOT_FOUND");
    expect(await at.connections()).toEqual([]);
  });

  it("[TC-PDMCP-553] the same failure five times leaves one waiting request and no connection", async () => {
    const at = cloudflareBench(db);
    for (let nth = 0; nth < 5; nth += 1) expect(await at.tried(await at.ask(), { ...all, apiToken: "cf_tk-wrong" })).toBe("CLOUDFLARE_REQUEST_FAILED");
    expect([await db.getRepository(SecretRequest).count(), await at.waiting(), await at.connections()]).toEqual([5, 1, []]);
  });
});

describe("a host's credential", () => {
  const VALUE = "a-made-up-value-554\n";
  let h: CredentialsHarness;
  beforeEach(async () => { h = await credentialsHarness(); });
  afterEach(async () => { await h.close(); });
  const benchOf = () => kindBench(h.db, new HostCredentialPlace(h.service), ORG);
  const wanted = (more: Record<string, unknown> = {}): Record<string, unknown> => ({ credential: { kind: "env", target: "DEPLOY_TOKEN", targets: [{ tag: "build" }], ...more } });
  const valueOn = async (host: string): Promise<(string | undefined)[]> => (await h.service.itemsFor(ORG, host)).items.map(({ value }) => value);
  const names = async (): Promise<string[]> => (await h.service.list(ORG)).credentials.map(({ name }) => name);

  it("[TC-PDMCP-554] is made when the value comes, for the hosts that were asked for, and is nowhere before", async () => {
    const at = benchOf();
    const [one, two] = [await h.host(["build"]), await h.host()];
    const id = await at.ask("deploy", wanted());
    expect(await at.view(id)).toMatchObject({
      state: "waiting", address: null, target: { type: "host-credential", id: null, name: "deploy" }, replaces: false, fields: [{ name: "value", maxLength: 16_384 }],
      detail: { kind: "host-credential", credential: { kind: "env", target: "DEPLOY_TOKEN", replaceExisting: false, targets: [{ tag: "build" }] }, hosts: [{ hostId: one, label: "host-1", outcome: "deliver", full: false }] },
    });
    expect([await names(), await h.states(), h.told]).toEqual([[], [], []]);
    for (const [value, problem] of [["", "empty"], [" \n", "empty"], ["short", "too-short"], ["with a \0 in it", "characters"], ["a".repeat(16_385), "too-long"]] as const) {
      expect([problem, await at.tried(id, { value })]).toEqual([problem, `SECRET_VALUE_INVALID ${problem}`]);
    }
    expect(await names()).toEqual([]);

    expect(await at.send(id, { value: VALUE })).toMatchObject({ state: "stored", replaced: false });
    // Whole, its last line break too, and the delivery is told once.
    expect([await valueOn(one), await valueOn(two)]).toEqual([[VALUE], []]);
    await Bun.sleep(0);
    expect(h.told).toEqual([[one]]);
    const [made] = (await h.service.list(ORG)).credentials;
    expect(at.audited.at(-1)).toMatchObject({ action: "secret-request.store", id: made!.id });
    expect(await at.view(id)).toMatchObject({ state: "stored", target: { id: made!.id }, detail: { hosts: [{ hostId: one }] } });
    expect(await at.kept("made-up-value")).toBe(false);
  });

  it("[TC-PDMCP-554] of one that is there only the value is replaced", async () => {
    const at = benchOf();
    const host = await h.host(["build"]);
    const { id: credential, revision } = await h.service.create(ORG, { name: "deploy", kind: "file", target: ".config/deploy", replaceExisting: true, targets: [{ tag: "build" }], value: "the-old-value" }, "u-9");
    const id = await at.ask("deploy");
    expect(await at.view(id)).toMatchObject({ replaces: true, target: { id: credential }, detail: { credential: { kind: "file", target: ".config/deploy", replaceExisting: true } } });
    expect(await valueOn(host)).toEqual(["the-old-value"]);
    expect(await at.send(id, { value: VALUE })).toMatchObject({ replaced: true });
    const [now] = (await h.service.list(ORG)).credentials;
    expect(now).toMatchObject({ id: credential, kind: "file", target: ".config/deploy", replaceExisting: true, targets: [{ tag: "build" }] });
    expect([now!.revision === revision, await valueOn(host)]).toEqual([false, [VALUE]]);
  });

  it("[TC-PDMCP-554] only a key with hosts:credentials asks, and it holds that until the value is stored", async () => {
    const at = benchOf();
    await h.host(["build"]);
    at.set.permitted = false;
    expect(await codeOf(at.ask("deploy", wanted()))).toBe("CREDENTIAL_PERSON_REQUIRED");
    expect(await h.db.getRepository(SecretRequest).count()).toBe(0);
    at.set.permitted = true;
    const id = await at.ask("deploy", wanted());
    const other = at.key("key-2");
    expect((await at.replicas[0].status(other, id)).state).toBe("waiting");
    at.set.permitted = false;
    // The key that asked hears why; another one not even the credential's name.
    expect([await at.state(id), await codeOf(at.replicas[0].status(other, id))]).toEqual(["key-unusable", "SECRET_REQUEST_NOT_FOUND"]);
    expect(await at.tried(id, { value: VALUE })).toBe("SECRET_REQUEST_CLOSED key-unusable");
    at.set.permitted = true;
    at.set.between = async () => { at.set.permitted = false; };
    expect(await at.tried(id, { value: VALUE })).toBe("SECRET_REQUEST_CLOSED key-unusable");
    expect(await names()).toEqual([]);
  });

  it("[TC-PDMCP-554] a value never reaches a host that was not among those asked for", async () => {
    const at = benchOf();
    const [one, two] = [await h.host(["build"]), await h.host()];
    const id = await at.ask("deploy", wanted());
    // The tag is added while the value is on its way; both take turns, whichever comes first.
    at.set.between = async () => { at.set.between = async () => undefined; await h.hosts.update(ORG, two, { tags: ["build"] }, { granter: JUDGED_EARLIER }); };
    expect(await at.tried(id, { value: VALUE })).toBe("SECRET_REQUEST_CLOSED address-changed");
    expect([await at.state(id), await names(), await valueOn(two)]).toEqual(["address-changed", [], []]);

    // One host fewer is no other place, once the page shows it.
    const second = await at.ask("deploy", wanted());
    await h.hosts.update(ORG, two, { tags: [] }, { granter: JUDGED_EARLIER });
    expect((await at.view(second)).state).toBe("waiting");
    expect(await at.tried(second, { value: VALUE })).toBe("ok");
    expect([await valueOn(one), await valueOn(two)]).toEqual([[VALUE], []]);

    // Of one that is there: assigned further, or allowed to overwrite files, since it was asked for.
    const credential = (await h.service.list(ORG)).credentials[0]!.id;
    const third = await at.ask("deploy");
    await h.service.update(ORG, credential, { targets: [{ tag: "build" }, { hostId: two }] });
    expect(await at.tried(third, { value: "another-value" })).toBe("SECRET_REQUEST_CLOSED address-changed");
    const { id: file } = await h.service.create(ORG, { name: "file", kind: "file", target: "a", targets: [{ hostId: one }], value: "the-old-value" }, null);
    const fourth = await at.ask("file");
    await h.service.update(ORG, file, { targets: [{ hostId: one }], replaceExisting: true });
    expect(await at.tried(fourth, { value: "another-value" })).toBe("SECRET_REQUEST_CLOSED address-changed");
  });

  it("[TC-PDMCP-560] a host that the page did not show gets nothing, though the AI had asked for it", async () => {
    const at = benchOf();
    const [shown, other] = [await h.host(["build"]), await h.host(["build"])];
    const id = await at.ask("deploy", wanted());
    const tag = (tags: string[]): Promise<unknown> => h.hosts.update(ORG, other, { tags }, { granter: JUDGED_EARLIER });
    await tag([]);
    expect((await at.view(id)).detail).toMatchObject({ hosts: [{ hostId: shown }] });
    await tag(["build"]);
    expect(await at.tried(id, { value: VALUE })).toBe("SECRET_REQUEST_CHANGED");
    // The same while the value is on its way.
    await tag([]);
    await at.view(id);
    at.set.between = async () => { at.set.between = async () => undefined; await tag(["build"]); };
    expect(await at.tried(id, { value: VALUE })).toBe("SECRET_REQUEST_CHANGED");
    expect([await names(), await valueOn(shown), await valueOn(other), await at.state(id)]).toEqual([[], [], [], "waiting"]);
    expect(at.audited.at(-1)).toMatchObject({ action: "secret-request.refuse", metadata: { code: "SECRET_REQUEST_CHANGED" } });
    await at.view(id);
    expect(await at.tried(id, { value: VALUE })).toBe("ok");
    expect(await valueOn(other)).toEqual([VALUE]);
  });

  it("[TC-PDMCP-560] a value that the page said another one wins over is not delivered once that one is gone", async () => {
    const at = benchOf();
    const host = await h.host(["build"]);
    const { id: winner } = await h.service.create(ORG, { name: "other", kind: "env", target: "DEPLOY_TOKEN", targets: [{ hostId: host }], value: "the-old-value" }, null);
    const id = await at.ask("deploy", wanted());
    expect((await at.view(id)).detail).toMatchObject({ hosts: [{ hostId: host, outcome: "overridden" }] });
    await h.service.remove(ORG, winner);
    expect([await at.tried(id, { value: VALUE }), await valueOn(host)]).toEqual(["SECRET_REQUEST_CHANGED", []]);
  });

  it("[TC-PDMCP-560] of ten values at once, through two processes, the others hear that one was stored, not that something changed", async () => {
    const at = benchOf();
    await h.host(["build"]);
    const id = await at.ask("deploy", wanted());
    const said = await Promise.all(Array.from({ length: 10 }, (_, nth) => at.tried(id, { value: `${VALUE}${nth}` }, nth)));
    expect([said.filter((code) => code === "ok").length, new Set(said)]).toEqual([1, new Set(["ok", "SECRET_REQUEST_CLOSED stored"])]);
  });

  it("[TC-PDMCP-554] a tag that is added while the value is written waits, and is judged with the credential there", async () => {
    const at = benchOf();
    const [one, two] = [await h.host(["build"]), await h.host()];
    const id = await at.ask("deploy", wanted());
    // Between the judging of the hosts and the writing: a tag that would bring another host in has to wait for its turn.
    let tagged: Promise<string> | undefined;
    let done = false;
    h.service.setMachineGuard(async () => {
      tagged ??= codeOf(h.hosts.update(ORG, two, { tags: ["build"] })).finally(() => { done = true; });
      await Bun.sleep(50);
      expect(done).toBe(false);
    });
    expect(await at.tried(id, { value: VALUE })).toBe("ok");
    expect(await tagged).toBe("TAG_GRANTS_CREDENTIALS");
    expect([await valueOn(one), await valueOn(two)]).toEqual([[VALUE], []]);
  });

  it("[TC-PDMCP-554] is refused where the settings or a key would be, and without repeating what was sent", async () => {
    const at = benchOf();
    const host = await h.host(["build"]);
    const theirs = await h.host([], OTHER_ORG);
    await h.service.create(ORG, { name: "taken", kind: "env", target: "TAKEN", targets: [], value: "the-old-value" }, null);
    for (const [target, settings, code] of [
      [undefined, wanted(), "VALIDATION_ERROR"], ["deploy", {}, "CREDENTIAL_NOT_FOUND"], ["taken", wanted(), "CREDENTIAL_NAME_TAKEN"],
      ["deploy", { ...wanted(), value: "tk_sent-along" }, "VALIDATION_ERROR"], ["deploy", wanted({ value: "tk_sent-along" }), "VALIDATION_ERROR"], ["taken", { value: "tk_sent-along" }, "VALIDATION_ERROR"],
      ["deploy", wanted({ target: "PATH" }), "CREDENTIAL_INVALID"], ["deploy", wanted({ target: "tk_sent-along" }), "CREDENTIAL_INVALID"], ["Tk_sent-along", wanted(), "CREDENTIAL_INVALID"],
      ["deploy", wanted({ kind: "file", target: "../tk_sent-along" }), "CREDENTIAL_INVALID"], ["deploy", wanted({ targets: [{ hostId: theirs }] }), "HOST_NOT_FOUND"],
    ] as const) {
      const failure = await at.ask(target, settings).then(() => null, (error: unknown) => error);
      expect([target, settings, failure]).toMatchObject([target, settings, { code }]);
      expect(JSON.stringify([String(failure), failure])).not.toContain("k_sent-along");
    }
    // A machine whose provider nobody confirmed gets nothing that a key chose, whoever enters the value.
    let confirmed = false;
    h.service.setMachineGuard(async (_org, hosts) => { if (!confirmed && hosts.includes(host)) throw Object.assign(new Error(), { code: "VM_PROVIDER_UNCONFIRMED" }); });
    expect(await at.ask("deploy", wanted()).then(() => null, ({ code }: { code: string }) => code)).toBe("INTERNAL_ERROR");
    confirmed = true;
    const id = await at.ask("deploy", wanted());
    confirmed = false;
    expect(await at.tried(id, { value: VALUE })).toBe("INTERNAL_ERROR");
    expect(await names()).toEqual(["taken"]);
  });

  it("[TC-PDMCP-554] a name taken, or a credential deleted and made again, since then gets nothing", async () => {
    const at = benchOf();
    await h.host(["build"]);
    const id = await at.ask("deploy", wanted());
    const { id: other } = await h.service.create(ORG, { name: "deploy", kind: "env", target: "OTHER", targets: [], value: "the-old-value" }, null);
    expect([await at.state(id), await at.tried(id, { value: VALUE })]).toEqual(["target-gone", "SECRET_REQUEST_CLOSED target-gone"]);
    const second = await at.ask("deploy");
    await h.service.remove(ORG, other);
    await h.service.create(ORG, { name: "deploy", kind: "env", target: "OTHER", targets: [], value: "the-old-value" }, null);
    expect(await at.tried(second, { value: VALUE })).toBe("SECRET_REQUEST_CLOSED target-gone");
    expect(await at.view(second)).toMatchObject({ state: "target-gone", replaces: false, detail: { credential: { target: "OTHER" }, hosts: [] } });
  });

  it("[TC-PDMCP-554] the same failure five times leaves one waiting request, no credential and nothing to deliver", async () => {
    const at = benchOf();
    await h.host(["build"]);
    for (let nth = 0; nth < 5; nth += 1) {
      const id = await at.ask("deploy", wanted());
      await h.db.query(`CREATE TRIGGER broken BEFORE UPDATE ON secret_requests BEGIN SELECT RAISE(ABORT, 'the words of the database'); END`);
      expect(await at.tried(id, { value: VALUE })).toBe("INTERNAL_ERROR");
      await h.db.query("DROP TRIGGER broken");
    }
    await Bun.sleep(0);
    expect([await h.db.getRepository(SecretRequest).count(), await at.waiting(), await names(), await h.db.getRepository(HostCredentialStateRow).count(), h.told]).toEqual([5, 1, [], 0, []]);
    // The turn was given back each time.
    expect(await at.tried(await at.ask("deploy", wanted()), { value: VALUE })).toBe("ok");
  });
});
