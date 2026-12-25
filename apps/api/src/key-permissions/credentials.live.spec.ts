import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { LIVE_ADMIN, startLiveApi, type LiveApi, type Who } from "../testing/live-api";
import { settingsKey } from "../vm/vm-providers.service";
import { AT, keyDoors, type Json, type Key, type KeyDoors, type Said } from "./key-doors.fixture";

/**
 * What `hosts:credentials` lets an API key do with stored credentials, asked of the running API over REST and MCP. The
 * two host actions that ask a VM provider are in `vm/vm-credentials.spec.ts`; here its machines are rows in the database.
 */

const VALUE = "a-made-up-value-5208";
const OTHER_VALUE = "another-made-up-value-9917";
const NOWHERE = "00000000-0000-4000-8000-000000000000";

let api: LiveApi;
let owner: Who;
let doors: KeyDoors;
let org: string;
let theirs: string;
/** Everything a key was told, searched for the values at the end. */
const told: string[] = [];
const ok: KeyDoors["ok"] = (...asked) => doors.ok(...asked);
const makeKey: KeyDoors["makeKey"] = (...asked) => doors.makeKey(...asked);
const give: KeyDoors["give"] = (...asked) => doors.give(...asked);
const audits: KeyDoors["audits"] = (action) => doors.audits(action);
/** The last row of a tool, once it is the one `wanted`. */
const lastOnce = async (action: string, wanted: (row: Json) => boolean): Promise<Json | undefined> =>
  (await doors.auditsOnce(action, (rows) => rows.length > 0 && wanted(rows[rows.length - 1]!))).at(-1);
async function tool(key: Key, name: string, args: Json): Promise<Said> {
  const said = await doors.tool(key, name, args);
  told.push(said.text);
  return said;
}
async function rest(key: Key, method: string, path: string, body?: unknown): Promise<Said> {
  const said = await doors.rest(key, method, path, body);
  told.push(said.text);
  return said;
}

let made = 0;
const label = (): string => `box-${(made += 1)}`;
const addHost = async (tags: string[] = []): Promise<string> => String((await ok(owner, "POST", "/hosts", { label: label(), tags })).id);
const tagsOf = async (id: string): Promise<unknown> => (await ok(owner, "GET", `/hosts/${id}`)).tags;
/** A credential of its own for each test, so that no test's tags mean anything in another. */
async function store(targets: Json[] = [], more: Json = {}): Promise<{ id: string; name: string }> {
  const name = `held-${(made += 1)}`;
  return { id: String((await ok(owner, "POST", "/host-credentials", { name, kind: "env", target: name.toUpperCase().replace("-", "_"), value: VALUE, targets, ...more })).id), name };
}
/** Takes them away again: a scope holds only so many. */
const discard = async (ids: string[]): Promise<void> => { for (const id of ids) await ok(owner, "DELETE", `/host-credentials/${id}`); };
const on = async (id: string): Promise<string[]> => {
  const { credentials } = await ok(owner, "GET", "/host-credentials") as { credentials: { id: string; hosts: { hostId: string; state: string }[] }[] };
  return (credentials.find((one) => one.id === id)?.hosts ?? []).map(({ hostId }) => hostId).sort();
};
const items = ({ body }: Said): Json[] => body.willDestroy as Json[];
/** Asks once without `confirm`, which must do nothing, and then again with what the plan says. */
async function confirmed(key: Key, name: string, args: Json): Promise<{ plan: Said; result: Said }> {
  const plan = await tool(key, name, args);
  expect([name, plan.body.pdmux ?? plan.text]).toEqual([name, "dry-run"]);
  return { plan, result: await tool(key, name, plan.body.retryWith as Json) };
}

/** One tag's list on a host, as a desktop app sends it. */
async function sync(key: Key, host: string, tags: string[]): Promise<Said> {
  const device = { version: 1, deviceId: "99999999-9999-4999-8999-999999999999", name: "Laptop" };
  const { records } = await ok(owner, "POST", "/desktop/sync", { ...device, changes: [] }) as { records: { key: string; hash: string; value: Json }[] };
  const { hash, ...record } = records.find((one) => one.key.endsWith(host)) ?? { hash: "", key: "", value: {} };
  return rest(key, "POST", "/desktop/sync", { ...device, changes: [{ ...record, value: { ...record.value, tags }, base: hash }] });
}

/**
 * The machine pdmux made for a new host, at a provider that a person confirmed or not. Straight into the database: no
 * provider is there to make one. `noted`: what was noted when it was made, nothing for one from before that was kept.
 */
async function machine(tags: string[], { confirmed = false, template = 9001, noted }: { confirmed?: boolean; template?: number; noted?: boolean } = {}): Promise<string> {
  const host = await addHost(tags);
  const provider = crypto.randomUUID();
  const settings = {
    kind: "proxmox" as const, secret: "sealed",
    config: { baseUrl: "https://pve.example.test:8006", tokenId: "t", caCertificate: null, enrollUrl: null, sleepRequiresTag: null, backupBeforeSleep: null, defaults: { template: { node: "n1", vmid: 9001 } } } as never,
  };
  const db = new Database(api.databaseFile);
  db.run("PRAGMA busy_timeout = 5000");
  db.query('INSERT INTO vm_providers (id, "organizationId", kind, name, config, secret, "confirmedSettings") VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(provider, org, settings.kind, `lab-${provider.slice(0, 8)}`, JSON.stringify(settings.config), settings.secret, confirmed ? settingsKey(settings) : null);
  db.query('INSERT INTO host_vms (id, "organizationId", "hostId", "providerId", location, "externalId", name, origin, spec, tags) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(crypto.randomUUID(), org, host, provider, "n1", "500", "box-500", "created", JSON.stringify({ template: `n1/${template}`, confirmed: noted }), "[]");
  db.close();
  return host;
}
const stands = async (id: string, host: string): Promise<string | null> => {
  const { credentials } = await ok(owner, "GET", "/host-credentials") as { credentials: { id: string; hosts: { hostId: string; state: string }[] }[] };
  return credentials.find((one) => one.id === id)?.hosts.find(({ hostId }) => hostId === host)?.state ?? null;
};

beforeAll(async () => {
  api = await startLiveApi({ LOG_LEVEL: "debug" });
  owner = (await api.signIn(LIVE_ADMIN)).who;
  doors = keyDoors(api, owner);
  await ok(owner, "PUT", "/account/settings", { teams: true });
  org = String((await ok(owner, "POST", "/api/auth/organization/create", { name: "Alpha", slug: "alpha" })).id);
  await ok(owner, "POST", "/api/auth/organization/set-active", { organizationId: org });
  await ok(owner, "PUT", "/fleet/settings", { mcpUserTokens: true });
  const other = await api.signIn("elsewhere@example.com");
  theirs = String((await ok(other.who, "POST", "/hosts", { label: "theirs", tags: ["laptop"] })).id);
}, 60_000);
afterAll(async () => { await api?.stop(); });

describe("a key with hosts:credentials", () => {
  it("[TC-PDMCP-470] lists, assigns, previews, sends again and deletes, over REST and MCP with the same answer", async () => {
    const key = await makeKey();
    await give(key, "hosts:credentials");
    const [a, b] = [await addHost(["one"]), await addHost()];
    const { id, name } = await store([{ tag: "one" }]);

    const listed = await rest(key, "GET", "/host-credentials");
    expect(listed.body).toEqual(await ok(owner, "GET", "/host-credentials"));
    expect((await tool(key, "credentials_list", {})).body).toEqual(listed.body);
    const here = await rest(key, "GET", `/hosts/${a}/credentials`);
    expect(JSON.stringify(here.body)).toContain(name);
    expect((await tool(key, "host_credentials", { hostId: a })).body).toEqual(here.body);
    const targets = [{ tag: "one" }, { hostId: b }];
    const preview = await rest(key, "POST", "/host-credentials/preview", { id, targets });
    expect((preview.body.hosts as Json[]).map(({ hostId }) => hostId).sort()).toEqual([a, b].sort());
    expect((await tool(key, "credential_preview", { credentialId: id, targets })).body).toEqual(preview.body);
    expect(await on(id)).toEqual([a]);

    expect((await rest(key, "PUT", `/host-credentials/${id}`, { targets })).status).toBe(200);
    expect(await on(id)).toEqual([a, b].sort());
    expect((await rest(key, "POST", `/host-credentials/${id}/apply`, { hostId: b })).body).toMatchObject({ id, hosts: [{ hostId: b }] });
    const { plan, result } = await confirmed(key, "credential_update", { credentialId: id, targets: [{ hostId: b }] });
    expect(items(plan)).toContainEqual(expect.objectContaining({ id: a, note: expect.stringContaining(`loses the credential "${name}"`) }));
    expect((result.body.result as Json).targets).toEqual([{ hostId: b }]);
    expect(((await ok(owner, "GET", "/host-credentials")).credentials as { id: string; targets: unknown }[]).find((one) => one.id === id)?.targets).toEqual([{ hostId: b }]);
    const again = await confirmed(key, "credential_apply", { credentialId: id, hostId: b });
    expect(items(again.plan)).toEqual([expect.objectContaining({ id: b, note: expect.stringContaining("once more") })]);
    expect(((again.result.body.result as Json).hosts as Json[]).map(({ hostId }) => hostId)).toEqual([b]);

    expect((await confirmed(key, "credential_delete", { credentialId: id })).result.body.result).toEqual({ id, name });
    const second = await store();
    expect((await rest(key, "DELETE", `/host-credentials/${second.id}`)).status).toBeLessThan(300);
    const left = JSON.stringify((await ok(owner, "GET", "/host-credentials")).credentials);
    for (const gone of [id, second.id]) expect(left).not.toContain(gone);
  }, 30_000);

  it("[TC-PDMCP-471] is refused without it, with another one, after its end and after it is taken back, and told which is missing", async () => {
    const key = await makeKey();
    const host = await addHost(["asked"]);
    const { id } = await store([{ tag: "asked" }]);
    const asks = async (): Promise<Said[]> => {
      const said: Said[] = [];
      for (const [method, path, body] of [
        ["GET", "/host-credentials"], ["POST", "/host-credentials", {}], ["PUT", `/host-credentials/${id}`, { targets: [] }], ["DELETE", `/host-credentials/${id}`],
        ["POST", "/host-credentials/preview", { id, targets: [] }], ["POST", `/host-credentials/${id}/apply`, {}], ["GET", `/hosts/${host}/credentials`],
      ] as const) said.push(await rest(key, method, path, body));
      for (const confirm of [false, true]) {
        said.push(await tool(key, "credential_update", { credentialId: id, targets: [], confirm }), await tool(key, "credential_delete", { credentialId: id, confirm }), await tool(key, "credential_apply", { credentialId: id, confirm }));
      }
      said.push(await tool(key, "credentials_list", {}), await tool(key, "host_credentials", { hostId: host }), await tool(key, "credential_preview", { credentialId: id, targets: [] }));
      return said;
    };
    const refused = async (when: string): Promise<void> => {
      const said = await asks();
      expect(said).toHaveLength(16);
      for (const { code, text } of said) expect([when, code, text.includes("missing permission: hosts:credentials")]).toEqual([when, "CREDENTIAL_PERSON_REQUIRED", true]);
    };
    await refused("none");
    await give(key, "runs:override", "hosts:ai-sign-in", "hosts:ai-cli");
    await refused("others");
    doors.runOut((await give(key, "hosts:credentials")).id);
    await refused("ended");
    const held = await give(key, "hosts:credentials");
    expect((await rest(key, "GET", "/host-credentials")).status).toBe(200);
    await ok(owner, "DELETE", `${AT}/${held.id}`);
    await refused("taken back");
    expect(await on(id)).toEqual([host]);
  }, 30_000);

  it("[TC-PDMCP-471] a lower tier is not given it, and a host or a credential of another scope is not there", async () => {
    const low = await makeKey("write");
    expect((await api.ask(owner, "POST", AT, { keyId: low.id, permissions: ["hosts:credentials"], days: 7 })).code).toBe("KEY_PERMISSION_TIER_TOO_LOW");
    expect((await rest(low, "GET", "/host-credentials")).code).toBe("CREDENTIAL_PERSON_REQUIRED");
    expect((await tool(low, "credentials_list", {})).text).toMatch(/not found/);

    const key = await makeKey();
    await give(key, "hosts:credentials");
    const { id } = await store();
    for (const said of [
      await rest(key, "GET", `/hosts/${theirs}/credentials`), await tool(key, "host_credentials", { hostId: theirs }),
      await rest(key, "PUT", `/host-credentials/${id}`, { targets: [{ hostId: theirs }] }), await tool(key, "credential_update", { credentialId: id, targets: [{ hostId: theirs }] }),
      await rest(key, "PATCH", `/hosts/${theirs}`, { tags: [] }), await tool(key, "host_update", { hostId: theirs, tags: [] }), await tool(key, "host_install_command", { hostId: theirs, confirm: true }),
    ]) expect(said.code).toBe("HOST_NOT_FOUND");
    for (const said of [await rest(key, "PUT", `/host-credentials/${NOWHERE}`, { targets: [] }), await tool(key, "credential_delete", { credentialId: NOWHERE, confirm: true })]) expect(said.code).toBe("CREDENTIAL_NOT_FOUND");
  }, 20_000);

  it("[TC-PDMCP-472] stores and replaces no value, whatever the request looks like, and is told why", async () => {
    const key = await makeKey();
    await give(key, "hosts:credentials");
    const { id, name } = await store();
    const revision = async (): Promise<unknown> => ((await ok(owner, "GET", "/host-credentials")).credentials as Json[]).find((one) => one.id === id)?.revision;
    const before = await revision();
    const create = { name: "by-key", kind: "env", target: "BY_KEY", targets: [] };
    for (const body of [{ ...create, value: OTHER_VALUE }, create, {}]) expect(await rest(key, "POST", "/host-credentials", body)).toMatchObject({ status: 403, code: "CREDENTIAL_VALUE_PERSON_REQUIRED" });
    for (const value of [OTHER_VALUE, "", null, { nested: OTHER_VALUE }]) {
      expect(await rest(key, "PUT", `/host-credentials/${id}`, { targets: [{ tag: "sneaked" }], value })).toMatchObject({ status: 403, code: "CREDENTIAL_VALUE_PERSON_REQUIRED" });
    }
    for (const confirm of [false, true]) expect((await tool(key, "credential_update", { credentialId: id, targets: [{ tag: "sneaked" }], value: OTHER_VALUE, confirm })).code).toBe("CREDENTIAL_VALUE_PERSON_REQUIRED");
    const [one] = ((await ok(owner, "GET", "/host-credentials")).credentials as Json[]).filter((each) => each.id === id || each.name === "by-key");
    expect([one?.name, one?.targets, await revision()]).toEqual([name, [], before]);
    // The person replaces it in the same way, so it is the key that was refused.
    await ok(owner, "PUT", `/host-credentials/${id}`, { targets: [], value: OTHER_VALUE });
    expect(await revision()).not.toBe(before);
  });
});

describe("the host actions that credentials hang on", () => {
  it("[TC-PDMCP-473] a key with it makes and edits such a host and gets its code and tokens; one without is refused as before, with what is missing", async () => {
    const [yes, no] = [await makeKey(), await makeKey()];
    await give(yes, "hosts:credentials");
    await give(no, "runs:override");
    const [one, two] = [await store([{ tag: "vault" }]), await store([{ tag: "safe" }])];
    const [plain, vaulted] = [await addHost(["other"]), await addHost(["vault"])];
    const token = String((await ok(owner, "POST", `/hosts/${vaulted}/tokens`, { name: "by hand" })).id);
    const asks: [string, string, string, Json][] = [
      ["TAG_GRANTS_CREDENTIALS", "POST", "/hosts", { label: "made by a key", tags: ["vault", "safe"] }], ["TAG_GRANTS_CREDENTIALS", "PATCH", `/hosts/${plain}`, { tags: ["other", "vault", "safe"] }],
      ["HOST_HOLDS_CREDENTIALS", "POST", `/hosts/${vaulted}/enrollments`, {}], ["HOST_HOLDS_CREDENTIALS", "POST", `/hosts/${vaulted}/tokens`, { name: "by key" }],
      ["HOST_HOLDS_CREDENTIALS", "POST", `/hosts/${vaulted}/tokens/${token}/rotate`, {}],
    ];
    for (const [code, method, path, body] of asks) {
      const said = await rest(no, method, path, body);
      expect([path, said.status, said.code, said.text.includes("missing permission: hosts:credentials")]).toEqual([path, 403, code, true]);
      if (code === "TAG_GRANTS_CREDENTIALS") expect(said.text).toMatch(/"tags":\["(vault","safe|safe","vault)"\]/);
    }
    for (const confirm of [false, true]) {
      for (const [name, args] of [["host_create", { label: "sneaked", tags: ["vault"] }], ["host_update", { hostId: plain, tags: ["vault"] }], ["host_install_command", { hostId: vaulted }]] as const) {
        const said = await tool(no, name, { ...args, confirm });
        expect([name, /^(TAG_GRANTS|HOST_HOLDS)_CREDENTIALS$/.test(said.code ?? ""), said.text.includes("missing permission: hosts:credentials")]).toEqual([name, true, true]);
      }
    }
    expect([await tagsOf(plain), await on(one.id), await on(two.id)]).toEqual([["other"], [vaulted], []]);

    const answers: Said[] = [];
    for (const [, method, path, body] of asks) answers.push(await rest(yes, method, path, body));
    expect(answers.map(({ status }) => status)).toEqual([201, 200, 201, 201, 200]);
    const created = answers[0]?.body as { id: string; enrollment: { code: string } | null };
    // The code is a live one: whoever spends it is that host.
    expect((await api.ask({}, "POST", "/agent/enroll", { code: created.enrollment?.code })).body.hostId).toBe(created.id);
    expect(await on(one.id)).toEqual([plain, vaulted, created.id].sort());
    expect(await on(two.id)).toEqual([plain, created.id].sort());
  }, 30_000);

  it("[TC-PDMCP-481] a key handles only the credentials of the scope it was made in, and moves no host to where another scope's would arrive", async () => {
    const [yes, no] = [await makeKey(), await makeKey()];
    await give(yes, "hosts:credentials");
    const { id, name } = await store([{ tag: "stays" }]);
    const held = await addHost(["stays"]);
    expect((await rest(yes, "POST", `/hosts/${held}/move`, { targetEmail: LIVE_ADMIN })).code).toBe("HOST_HOLDS_CREDENTIALS");
    expect(await on(id)).toEqual([held]);
    await ok(owner, "POST", "/api/auth/organization/set-active", { organizationId: null });
    await ok(owner, "PUT", "/fleet/settings", { mcpUserTokens: true });
    const own = await store([{ tag: "laptop" }]);
    const personal = await makeKey();
    await give(personal, "hosts:credentials");
    await ok(owner, "POST", "/api/auth/organization/set-active", { organizationId: org });
    for (const [key, there, not] of [[yes, { id, name }, own], [personal, own, { id, name }]] as const) {
      for (const said of [await rest(key, "GET", "/host-credentials"), await tool(key, "credentials_list", {})]) expect([said.text.includes(there.name), said.text.includes(not.name)]).toEqual([true, false]);
      for (const said of [await rest(key, "PUT", `/host-credentials/${not.id}`, { targets: [] }), await tool(key, "credential_delete", { credentialId: not.id })]) expect(said.code).toBe("CREDENTIAL_NOT_FOUND");
    }
    const person = await api.signIn("elsewhere@example.com");
    await ok(person.who, "POST", "/host-credentials", { name: "mine", kind: "env", target: "MINE", value: VALUE, targets: [{ tag: "laptop" }] });
    const host = await addHost(["laptop"]);
    const move = (key: Key, targetEmail: string): Promise<Said> => rest(key, "POST", `/hosts/${host}/move`, { targetEmail });
    const moves = audits("host.move").length;
    for (const key of [yes, no]) {
      for (const email of [LIVE_ADMIN, "elsewhere@example.com"]) {
        const { code, text } = await move(key, email);
        // Neither the tag nor the credential, and no permission to ask for: none would help.
        expect([code, text.includes("laptop"), text.includes(own.name), text.includes("mine"), text.includes("hosts:credentials")]).toEqual(["TAG_GRANTS_CREDENTIALS", false, false, false, false]);
      }
    }
    expect([audits("host.move").length, (await ok(owner, "GET", `/hosts/${host}`)).id]).toEqual([moves, host]);
    // The person may, and a key where nothing arrives.
    expect((await api.ask(owner, "POST", `/hosts/${host}/move`, { targetEmail: LIVE_ADMIN })).status).toBe(200);
    expect((await rest(yes, "POST", `/hosts/${await addHost(["free"])}/move`, { targetEmail: LIVE_ADMIN })).status).toBe(200);
  }, 20_000);

  it("[TC-PDMCP-473] a tag that comes with a desktop sync is held to the same, and recorded", async () => {
    const [yes, no] = [await makeKey(), await makeKey()];
    await give(yes, "hosts:credentials");
    const { id } = await store([{ tag: "synced" }]);
    const host = await addHost();
    const send = (key: Key): Promise<Said> => sync(key, host, ["synced"]);
    const refused = await send(no);
    expect([refused.code, refused.text.includes("missing permission: hosts:credentials"), await on(id)]).toEqual(["TAG_GRANTS_CREDENTIALS", true, []]);
    expect((await send(yes)).status).toBeLessThan(300);
    expect(await on(id)).toEqual([host]);
    expect(audits("host.update").at(-1)).toMatchObject({ via: "desktop-sync", tags: { before: [], after: ["synced"] }, apiKey: { id: yes.id, name: yes.name }, permission: { name: "hosts:credentials" } });
  });

  describe("a machine made with settings that nobody confirmed", () => {
    const REFUSED = "VM_PROVIDER_UNCONFIRMED";
    const doorsTo = (key: Key): [string, (host: string, tags: string[]) => Promise<Said>][] => [
      ["REST", (host, tags) => rest(key, "PATCH", `/hosts/${host}`, { tags })],
      ["sync", (host, tags) => sync(key, host, tags)],
      ["MCP", async (host, tags) => {
        const plan = await tool(key, "host_update", { hostId: host, tags });
        // A plan refuses what the change would, and the change itself does too.
        const blind = await tool(key, "host_update", { hostId: host, tags, confirm: true });
        expect(blind.code).toBe(plan.code);
        return plan.body.pdmux === "dry-run" ? tool(key, "host_update", plan.body.retryWith as Json) : plan;
      }],
    ];
    /** Two credentials for one place, each on a tag of its own: with both tags neither is sent. */
    const clash = async (): Promise<{ one: string; two: string; tags: [string, string] }> => {
      const [place, tags] = [`SAME_${(made += 1)}`, [`left-${made}`, `right-${made}`] as [string, string]];
      const [one, two] = [await store([{ tag: tags[0] }], { target: place }), await store([{ tag: tags[1] }], { target: place })];
      return { one: one.id, two: two.id, tags };
    };

    it("[TC-PDMCP-480] gets none by a tag, by two that clash, or by taking one of them off, over REST, MCP and the desktop sync", async () => {
      const key = await makeKey();
      await give(key, "hosts:credentials");
      const { one, tags } = await clash();
      for (const made of [{}, { confirmed: true, template: 9002 }]) {
        for (const [door, put] of doorsTo(key)) {
          const host = await machine([], made);
          for (const asked of [[tags[0]], tags]) expect([door, asked, (await put(host, asked)).code]).toEqual([door, asked, REFUSED]);
          expect(await tagsOf(host)).toEqual([]);
          // A person put both on: what then keeps the value back is only that the two clash.
          await ok(owner, "PATCH", `/hosts/${host}`, { tags });
          expect([door, (await put(host, [tags[0]])).code, await tagsOf(host), await stands(one, host)]).toEqual([door, REFUSED, tags, "conflict"]);
          // Taking off what sends nothing is no matter.
          expect([door, (await put(host, [])).status < 300, await tagsOf(host)]).toEqual([door, true, []]);
        }
      }
      for (const [door, put] of doorsTo(key)) {
        const host = await machine([], { confirmed: true });
        for (const asked of [tags, [tags[0]]]) expect([door, (await put(host, asked)).code]).toEqual([door, null]);
        expect([door, await stands(one, host)]).toEqual([door, "waiting"]);
      }
    }, 60_000);

    it("[TC-PDMCP-480] nor by deleting or moving the credential in the way, by sending again, or by a code or a token for it", async () => {
      const key = await makeKey();
      await give(key, "hosts:credentials");
      const { one, two, tags } = await clash();
      const host = await machine(tags);
      const file = { kind: "file", target: `~/.config/held-${made}` };
      const direct = await store([{ hostId: host }], file);
      // One under it, for the same place: it is overridden until the one on the host itself goes.
      const under = await store([{ tag: tags[0] }], file);
      const asks: [string, string, Json | undefined, string, Json][] = [
        ["DELETE", `/host-credentials/${two}`, undefined, "credential_delete", { credentialId: two }],
        ["PUT", `/host-credentials/${two}`, { targets: [] }, "credential_update", { credentialId: two, targets: [] }],
        ["DELETE", `/host-credentials/${direct.id}`, undefined, "credential_delete", { credentialId: direct.id }],
        ["PUT", `/host-credentials/${direct.id}`, { targets: [{ hostId: host }], replaceExisting: true }, "credential_update", { credentialId: direct.id, targets: [{ hostId: host }], replaceExisting: true }],
        ["PUT", `/host-credentials/${one}`, { targets: [{ hostId: host }] }, "credential_update", { credentialId: one, targets: [{ hostId: host }] }],
        ["POST", `/host-credentials/${one}/apply`, {}, "credential_apply", { credentialId: one }],
        ["POST", `/host-credentials/${direct.id}/apply`, { hostId: host }, "credential_apply", { credentialId: direct.id, hostId: host }],
        ["POST", `/hosts/${host}/enrollments`, {}, "host_install_command", { hostId: host }],
      ];
      for (const [method, path, body, name, args] of asks) {
        expect([method, path, (await rest(key, method, path, body)).code]).toEqual([method, path, REFUSED]);
        for (const confirm of [false, true]) expect([name, args, (await tool(key, name, { ...args, confirm })).code]).toEqual([name, args, REFUSED]);
      }
      expect((await rest(key, "POST", `/hosts/${host}/tokens`, { name: "by key" })).code).toBe(REFUSED);
      expect([await stands(one, host), await stands(two, host), await stands(direct.id, host), await stands(under.id, host)]).toEqual(["conflict", "conflict", "waiting", "overridden"]);
      // What only takes one away is the key's to do.
      expect((await rest(key, "PUT", `/host-credentials/${under.id}`, { targets: [] })).status).toBe(200);
      expect((await rest(key, "DELETE", `/host-credentials/${direct.id}`)).status).toBeLessThan(300);
    }, 40_000);
  });

  /** `details` of a refusal: in the envelope over REST, on the second line of what a tool says. */
  const details = ({ status, body, text }: Said): unknown =>
    (status === 0 ? JSON.parse(text.slice(text.indexOf("\n") + 1)) as Json : body.error as Json).details;

  it("[TC-PDMCP-484] one made as confirmed gets it by a tag, a target, sending again, a code and a token, whatever the default is now", async () => {
    const key = await makeKey();
    await give(key, "hosts:credentials");
    const tag = `kept-${(made += 1)}`;
    const { id } = await store([{ tag }]);
    // Made from 9002 while that was the confirmed default; the default is 9001 now.
    const host = await machine([], { confirmed: true, noted: true, template: 9002 });
    const direct = await store();
    const asks: [string, string, Json][] = [
      ["PATCH", `/hosts/${host}`, { tags: [tag] }],
      ["PUT", `/host-credentials/${direct.id}`, { targets: [{ hostId: host }] }],
      ["POST", `/host-credentials/${id}/apply`, {}],
      ["POST", `/hosts/${host}/enrollments`, {}],
      ["POST", `/hosts/${host}/tokens`, { name: "by key" }],
    ];
    for (const [method, path, body] of asks) {
      const said = await rest(key, method, path, body);
      expect([method, path, said.code, said.status < 300]).toEqual([method, path, null, true]);
    }
    expect([await on(id), await on(direct.id)]).toEqual([[host], [host]]);
  });

  it("[TC-PDMCP-487] a refusal for a machine names its host, over REST and MCP, also among several", async () => {
    const key = await makeKey();
    await give(key, "hosts:credentials");
    const tag = `named-${(made += 1)}`;
    const { id } = await store([{ tag }]);
    const names = (hostId: string): object => ({ provider: expect.stringMatching(/^lab-/), hostId });
    // A provider that nobody confirmed, and a confirmed one with another default than the machine's template.
    for (const setup of [{}, { confirmed: true, template: 9002 }]) {
      const host = await machine([], setup);
      expect(details(await rest(key, "PATCH", `/hosts/${host}`, { tags: [tag] }))).toEqual(names(host));
      expect(details(await tool(key, "host_update", { hostId: host, tags: [tag] }))).toEqual(names(host));
    }
    // One credential sent again to two machines: the one in the way is named, and without it the other gets it.
    await machine([tag], { confirmed: true, noted: true });
    const odd = await machine([tag], { confirmed: true, noted: false });
    const sent = await rest(key, "POST", `/host-credentials/${id}/apply`, {});
    expect([sent.code, details(sent)]).toEqual(["VM_PROVIDER_UNCONFIRMED", names(odd)]);
    expect(details(await tool(key, "credential_apply", { credentialId: id }))).toEqual(names(odd));
    await ok(owner, "PATCH", `/hosts/${odd}`, { tags: [] });
    expect((await rest(key, "POST", `/host-credentials/${id}/apply`, {})).status).toBeLessThan(300);
  });

  it("[TC-PDMCP-474] over MCP it is shown each host and credential first, and nothing is done until confirm", async () => {
    const key = await makeKey();
    await give(key, "hosts:credentials");
    const [one, two] = [await store([{ tag: "shown" }]), await store([{ tag: "shown" }])];
    const host = await addHost(["shown"]);
    const names = (said: Said): boolean[] => [one, two].map(({ name }) => items(said).some(({ note }) => String(note).includes(JSON.stringify(name))));

    const hosts = async (): Promise<number> => ((await ok(owner, "GET", "/hosts")) as unknown as unknown[]).length;
    const before = await hosts();
    const plan = await tool(key, "host_create", { label: "by-mcp", tags: ["shown"] });
    expect([plan.body.pdmux, names(plan), await hosts()]).toEqual(["dry-run", [true, true], before]);
    const created = await tool(key, "host_create", plan.body.retryWith as Json);
    expect([String(created.body.command ?? created.text).includes("--code"), await hosts()]).toEqual([true, before + 1]);

    const live = async (): Promise<unknown> => (await tool(key, "host_enrollment_status", { hostId: host })).body.createdAt ?? null;
    const none = await live();
    const code = await tool(key, "host_install_command", { hostId: host });
    expect([code.body.pdmux, names(code), await live()]).toEqual(["dry-run", [true, true], none]);
    expect((await tool(key, "host_install_command", code.body.retryWith as Json)).text).toContain("--code");

    const { plan: off, result } = await confirmed(key, "host_update", { hostId: host, tags: [] });
    expect([names(off), result.status, await tagsOf(host)]).toEqual([[true, true], 200, []]);
    expect(items(off).every(({ id, note }) => id === host && String(note).startsWith("loses"))).toBe(true);
    // Where no credential moves nothing is asked, as before.
    expect((await tool(key, "host_update", { hostId: host, tags: ["free"], description: "rack 3" })).body.pdmux).toBeUndefined();
    expect(await tagsOf(host)).toEqual(["free"]);
  }, 30_000);

  it("[TC-PDMCP-474] a plan that no longer holds is refused and shown again, and so is confirm without a plan", async () => {
    const key = await makeKey();
    await give(key, "hosts:credentials");
    const { id } = await store([{ tag: "first" }]);
    const early = await addHost(["wide"]);
    const plan = await tool(key, "credential_update", { credentialId: id, targets: [{ tag: "wide" }] });
    const late = await addHost(["wide"]);
    const again = await tool(key, "credential_update", plan.body.retryWith as Json);
    expect([again.body.pdmux, again.body.confirmed, String(again.body.hint).startsWith("Nothing was done"), await on(id)]).toEqual(["dry-run", false, true, []]);
    expect(items(again).map((item) => item.id)).toEqual(expect.arrayContaining([early, late]));
    expect((await tool(key, "credential_update", again.body.retryWith as Json)).body.pdmux).toBe("done");
    expect(await on(id)).toEqual([early, late].sort());

    // A tag that carried one credential when it was shown, and two when it is put on.
    const host = await addHost();
    const tag = await tool(key, "host_update", { hostId: host, tags: ["wide"] });
    const second = await store([{ tag: "wide" }]);
    for (const args of [tag.body.retryWith as Json, { hostId: host, tags: ["wide"], confirm: true }]) {
      const said = await tool(key, "host_update", args);
      expect([said.body.pdmux, said.text.includes(second.name), await tagsOf(host)]).toEqual(["dry-run", true, []]);
    }
    for (const [name, args] of [["credential_delete", { credentialId: id }], ["host_install_command", { hostId: early }], ["host_create", { label: "blind", tags: ["wide"] }]] as const) {
      expect([name, (await tool(key, name, { ...args, confirm: true })).body.pdmux]).toEqual([name, "dry-run"]);
    }
    expect(await on(id)).toEqual([early, late].sort());
  }, 30_000);

  it("[TC-PDMCP-482] confirm without a plan does nothing with a credential, also while it is on no host", async () => {
    const key = await makeKey();
    await give(key, "hosts:credentials");
    const { id } = await store();
    const targets = async (): Promise<unknown> => ((await ok(owner, "GET", "/host-credentials")).credentials as Json[]).find((one) => one.id === id)?.targets;
    for (const [name, args] of [["credential_update", { targets: [{ tag: "nobody-has-it" }] }], ["credential_apply", {}], ["credential_delete", {}]] as const) {
      const blind = await tool(key, name, { credentialId: id, ...args, confirm: true });
      expect([name, blind.body.pdmux, blind.body.confirmed, String(blind.body.hint).startsWith("Nothing was done"), await targets()]).toEqual([name, "dry-run", false, true, []]);
    }
    const plan = await tool(key, "credential_update", { credentialId: id.toUpperCase(), targets: [{ tag: "nobody-has-it" }], confirm: true });
    expect((await tool(key, "credential_update", plan.body.retryWith as Json)).body.pdmux).toBe("done");
    expect(await targets()).toEqual([{ tag: "nobody-has-it" }]);
  }, 20_000);

  it("[TC-PDMCP-482] a plan is good for its tool, its arguments and the state it was made from, and for nothing else", async () => {
    const key = await makeKey();
    await give(key, "hosts:credentials");
    const { id } = await store([{ tag: "bound" }], { kind: "file", target: "~/.config/bound" });
    const other = await store();
    const targets = async (): Promise<unknown> => ((await ok(owner, "GET", "/host-credentials")).credentials as Json[]).find((one) => one.id === id)?.targets;
    const again = async (name: string, args: Json): Promise<void> => {
      const said = await tool(key, name, args);
      expect([name, args, said.body.pdmux, said.body.retryWith === undefined]).toEqual([name, args, "dry-run", false]);
      expect((said.body.retryWith as Json).shown).not.toBe(args.shown);
    };
    const plan = (await tool(key, "credential_update", { credentialId: id, targets: [{ tag: "bound" }, { tag: "later" }] })).body.retryWith as Json;
    // Nothing moves in any of these, so only the binding tells them apart.
    await again("credential_update", { ...plan, targets: [{ tag: "bound" }, { tag: "never-shown" }] });
    await again("credential_update", { ...plan, replaceExisting: true });
    await again("credential_update", { ...plan, credentialId: other.id });
    await again("credential_delete", { credentialId: id, confirm: true, shown: plan.shown });
    await again("credential_apply", { credentialId: id, confirm: true, shown: plan.shown });
    expect(await targets()).toEqual([{ tag: "bound" }]);
    // The same arguments, on no host: only the tool is another one.
    const sent = (await tool(key, "credential_apply", { credentialId: other.id })).body.retryWith as Json;
    await again("credential_delete", sent);
    // Somebody changed the targets meanwhile: the same call would now take that away.
    await ok(owner, "PUT", `/host-credentials/${id}`, { targets: [{ tag: "bound" }, { tag: "by-a-person" }] });
    await again("credential_update", plan);
    expect(await targets()).toEqual(expect.arrayContaining([{ tag: "by-a-person" }]));

    const box = (await tool(key, "host_create", { label: "shown-label", tags: ["bound"] })).body.retryWith as Json;
    await again("host_create", { ...box, label: "never-shown-label" });
    const host = await addHost(["kept"]);
    const edit = (await tool(key, "host_update", { hostId: host, tags: ["bound"] })).body.retryWith as Json;
    await again("host_update", { ...edit, description: "never shown" });
    await again("host_update", { ...edit, hostId: await addHost() });
    // Without the tags nothing would move, and still it is not what was shown.
    const { tags: _tags, ...rest } = edit;
    expect((await tool(key, "host_update", { ...rest, label: "never-shown-label" })).code).toBe("CREDENTIAL_PLAN_CHANGED");
    await ok(owner, "PATCH", `/hosts/${host}`, { tags: ["put-on-meanwhile"] });
    await again("host_update", edit);
    expect(await tagsOf(host)).toEqual(["put-on-meanwhile"]);
    const code = (await tool(key, "host_install_command", { hostId: await addHost(["bound"]) })).body.retryWith as Json;
    await again("host_install_command", { ...code, hostId: await addHost(["bound"]) });
  }, 40_000);

  it("[TC-PDMCP-474] a plan refuses what the confirmed call would, and its audit row names what was shown and the permission", async () => {
    const key = await makeKey();
    await give(key, "hosts:credentials");
    const { id, name } = await store([{ tag: "taken" }]);
    const [host, other] = [await addHost(), await addHost()];
    const taken = (await ok(owner, "GET", `/hosts/${other}`)).label;
    for (const confirm of [false, true]) {
      expect((await tool(key, "host_create", { label: taken, tags: ["taken"], confirm })).code).toBe("HOST_LABEL_TAKEN");
      expect((await tool(key, "host_update", { hostId: host, label: taken, tags: ["taken"], confirm })).code).toBe("HOST_LABEL_TAKEN");
      expect((await tool(key, "credential_update", { credentialId: id, targets: [{ hostId: NOWHERE }], confirm })).code).toBe("HOST_NOT_FOUND");
    }
    await tool(key, "host_update", { hostId: host, tags: ["taken"] });
    const planned = await lastOnce("mcp.tool.host_update", (row) => row.dryRun === true && JSON.stringify(row).includes(host));
    expect(planned).toMatchObject({ dryRun: true, credentials: [{ change: "receives", hostId: host, name }], permission: { name: "hosts:credentials" } });
    await tool(key, "credential_delete", { credentialId: id });
    const deletion = await lastOnce("mcp.tool.credential_delete", (row) => row.keyName === key.name && row.dryRun === true);
    expect(deletion).toMatchObject({ dryRun: true, permission: { name: "hosts:credentials" } });
  });

  it("[TC-PDMCP-474] a key without it still takes such a tag off, told that the host loses something but not what", async () => {
    const key = await makeKey();
    const { name } = await store([{ tag: "leaving" }]);
    const host = await addHost(["leaving", "free"]);
    const { plan } = await confirmed(key, "host_update", { hostId: host, tags: ["free"] });
    expect([items(plan).map(({ id }) => id), plan.text.includes(name), await tagsOf(host)]).toEqual([[host], false, ["free"]]);
    expect(audits("key.permission.refused").filter(({ key: who }) => (who as Json | undefined)?.id === key.id)).toEqual([]);
  });

  it("[TC-PDMCP-483] the audit row of that plan has the host and not the name, for the key may read the audit log; with the permission it has both", async () => {
    const [no, yes] = [await makeKey(), await makeKey()];
    await give(yes, "hosts:credentials");
    const { name } = await store([{ tag: "unnamed" }]);
    const host = await addHost(["unnamed"]);
    await tool(no, "host_update", { hostId: host, tags: [] });
    const row = await lastOnce("mcp.tool.host_update", (last) => last.keyName === no.name);
    expect(row).toMatchObject({ dryRun: true, keyName: no.name, tags: { before: ["unnamed"], after: [] }, credentials: [{ hostId: host }] });
    expect(JSON.stringify(row)).not.toContain(name);
    await tool(yes, "host_update", { hostId: host, tags: [] });
    expect(await lastOnce("mcp.tool.host_update", (last) => last.keyName === yes.name)).toMatchObject({ keyName: yes.name, credentials: [{ change: "loses", hostId: host, name }] });
  });

  it("[TC-PDMCP-493] without the permission no key hands a credential out by taking the tag off that kept it back, over REST, MCP or a sync", async () => {
    const [no, yes] = [await makeKey(), await makeKey()];
    await give(yes, "hosts:credentials");
    const target = `CLASH_${(made += 1)}`;
    const [first, second] = [await store([{ tag: "clash-a" }], { target }), await store([{ tag: "clash-b" }], { target })];
    const tags = ["clash-a", "clash-b", "plain"];
    const host = await addHost(tags);
    const states = async (): Promise<unknown> => [await stands(first.id, host), await stands(second.id, host)];
    expect(await states()).toEqual(["conflict", "conflict"]);

    const left = ["clash-b", "plain"];
    const refused = { code: "TAG_GRANTS_CREDENTIALS" };
    const answer = await rest(no, "PATCH", `/hosts/${host}`, { tags: left });
    expect([answer.status, answer.code, answer.text.includes(second.name)]).toEqual([403, refused.code, false]);
    expect(answer.text).toContain("missing permission: hosts:credentials");
    expect((await tool(no, "host_update", { hostId: host, tags: left })).code).toBe(refused.code);
    expect((await sync(no, host, left)).code).toBe(refused.code);
    expect([await tagsOf(host), await states()]).toEqual([tags, ["conflict", "conflict"]]);

    // What hands nothing out goes on working: a tag without a credential, both at once, and the last one.
    expect((await rest(no, "PATCH", `/hosts/${host}`, { tags: ["clash-a", "clash-b"] })).status).toBe(200);
    expect((await rest(no, "PATCH", `/hosts/${host}`, { tags: [] })).status).toBe(200);
    expect(await states()).toEqual([null, null]);
    const single = await addHost(["clash-a"]);
    expect((await rest(no, "PATCH", `/hosts/${single}`, { tags: [] })).status).toBe(200);

    // A person does it, and a key with the permission, which its record then names.
    for (const who of [owner, yes.who]) {
      const again = await addHost(tags);
      expect((await api.ask(who, "PATCH", `/hosts/${again}`, { tags: left })).status).toBe(200);
      expect(await stands(second.id, again)).toBe("waiting");
    }
    expect(audits("host.update").at(-1)).toMatchObject({ apiKey: { id: yes.id }, permission: { name: "hosts:credentials" } });
    await discard([first.id, second.id]);
  }, 20_000);

  it("[TC-PDMCP-493] of three that clash, a tag may go while the other two still do", async () => {
    const key = await makeKey();
    const target = `CLASH_${(made += 1)}`;
    const ids: string[] = [];
    for (const tag of ["three-a", "three-b", "three-c"]) ids.push((await store([{ tag }], { target })).id);
    const host = await addHost(["three-a", "three-b", "three-c"]);
    expect((await rest(key, "PATCH", `/hosts/${host}`, { tags: ["three-b", "three-c"] })).status).toBe(200);
    expect(await Promise.all(ids.map((id) => stands(id, host)))).toEqual([null, "conflict", "conflict"]);
    expect((await rest(key, "PATCH", `/hosts/${host}`, { tags: ["three-c"] })).code).toBe("TAG_GRANTS_CREDENTIALS");
    await discard(ids);
  });

  it("[TC-PDMCP-494] the audit log names stored credentials to a person and a key with the permission, and to no other key", async () => {
    const [no, yes] = [await makeKey(), await makeKey()];
    await give(yes, "hosts:credentials");
    const { id, name } = await store([{ tag: "logged-name" }]);
    const variable = name.toUpperCase().replace("-", "_");
    const host = await addHost(["logged-name"]);
    // A plan that names it in its own words.
    await tool(yes, "host_update", { hostId: host, tags: [] });
    const log = async (who: Who, query = "limit=100"): Promise<string> => (await fetch(`http://127.0.0.1:${api.port}/audit-logs?${query}`, { headers: who })).text();

    for (const who of [owner, yes.who]) {
      const text = await log(who);
      expect([text.includes(`"${name}"`), text.includes(variable)]).toEqual([true, true]);
      expect(JSON.parse(await log(who, `target=${name}`))).not.toEqual([]);
    }
    const [text, said] = [await log(no.who), await tool(no, "audit_logs_list", { limit: 100 })];
    for (const answered of [text, said.text]) {
      expect(answered).toContain("host-credential.create");
      expect([answered.includes(`"${name}"`), answered.includes(variable)]).toEqual([false, false]);
    }
    expect(JSON.parse(await log(no.who, `target=${name}`))).toEqual([]);
    expect((await tool(no, "audit_logs_list", { target: name })).body.entries).toEqual([]);
    expect((await tool(yes, "audit_logs_list", { limit: 100 })).text).toContain(`"${name}"`);
    await discard([id]);
  });

  it("[TC-PDMCP-475] every change is recorded with the key's name and the permission, over REST and MCP", async () => {
    const key = await makeKey();
    const held = await give(key, "hosts:credentials");
    const used = { permission: { id: held.id, name: "hosts:credentials" } };
    const [{ id }, second] = [await store(), await store()];
    const host = await addHost();
    await rest(key, "PUT", `/host-credentials/${id}`, { targets: [{ tag: "logged" }] });
    await rest(key, "PATCH", `/hosts/${host}`, { tags: ["logged"] });
    await rest(key, "POST", `/host-credentials/${id}/apply`, {});
    await rest(key, "POST", "/hosts", { label: label(), tags: ["logged"] });
    await rest(key, "POST", `/hosts/${host}/enrollments`, {});
    const token = (await rest(key, "POST", `/hosts/${host}/tokens`, { name: "by key" })).body;
    await rest(key, "POST", `/hosts/${host}/tokens/${String(token.id)}/rotate`, {});
    await rest(key, "DELETE", `/host-credentials/${second.id}`);
    for (const action of ["host-credential.update", "host.update", "host-credential.apply", "host.create", "agent.enrollment.create", "agent.token.create", "agent.token.rotate", "host-credential.delete"]) {
      expect([action, audits(action).at(-1)]).toMatchObject([action, { apiKey: { id: key.id, name: key.name }, ...used }]);
    }
    const third = await addHost();
    for (const [name, args] of [
      ["credential_update", { credentialId: id, targets: [{ tag: "logged" }, { hostId: third }] }], ["credential_apply", { credentialId: id }], ["host_update", { hostId: third, tags: ["logged"] }],
      ["host_create", { label: label(), tags: ["logged"] }], ["host_install_command", { hostId: third }], ["credential_delete", { credentialId: id }],
    ] as const) {
      const { body } = await tool(key, name, args);
      const result = body.pdmux === "dry-run" ? await tool(key, name, body.retryWith as Json) : null;
      expect([name, result?.body.pdmux]).not.toEqual([name, "dry-run"]);
      const row = await lastOnce(`mcp.tool.${name}`, (last) => last.keyName === key.name && last.confirmed === true);
      expect([name, row]).toMatchObject([name, { keyName: key.name, confirmed: true, ...used }]);
    }
    // Something that carries no credential used no permission, and says none.
    await rest(key, "PATCH", `/hosts/${third}`, { tags: ["free"] });
    expect(audits("host.update").at(-1)).not.toHaveProperty("permission");
  }, 40_000);

  it("[TC-PDMCP-472] no value is in any answer, audit row, permission row or line of the log", () => {
    const db = new Database(api.databaseFile, { readonly: true });
    const rows = JSON.stringify(["audit_logs", "api_key_permissions"].map((table) => db.query(`SELECT * FROM ${table}`).all()));
    db.close();
    expect([told.length > 100, rows.includes("hosts:credentials")]).toEqual([true, true]);
    for (const value of [VALUE, OTHER_VALUE]) expect([told.some((text) => text.includes(value)), rows.includes(value), api.logs().includes(value)]).toEqual([false, false, false]);
  });
});
