import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { LIVE_ADMIN, startLiveApi, until, type LiveApi, type Who } from "../testing/live-api";
import { FakeAgent } from "./host-credential-delivery.fixture";
import { databaseBytes, leaksOf, SENTINEL } from "./host-credentials.fixture";
import { dirname } from "node:path";

/** Delivery through the running API: a real connection, the real wiring, and who may read and ask for what. */

let api: LiveApi;
let admin: Who;
let member: Who;
let key: Who;

async function ok(who: Who, method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
  const answer = await api.ask(who, method, path, body);
  if (answer.status < 200 || answer.status > 299) throw new Error(`${method} ${path}: ${answer.status} ${answer.code}`);
  return answer.body;
}
async function hostWithToken(label: string): Promise<{ id: string; token: string }> {
  const id = String((await ok(admin, "POST", "/hosts", { label })).id);
  return { id, token: String((await ok(admin, "POST", `/hosts/${id}/tokens`, { name: "test" })).token) };
}
const make = (name: string, hostId: string): Promise<Record<string, unknown>> =>
  ok(admin, "POST", "/host-credentials", { name, kind: "env", target: name.toUpperCase().replace("-", "_"), value: SENTINEL, targets: [{ hostId }] });
const stateOn = async (name: string): Promise<string> => {
  const list = (await ok(admin, "GET", "/host-credentials")).credentials as { name: string; hosts: { state: string; code: string | null }[] }[];
  return list.find((entry) => entry.name === name)?.hosts.map(({ state, code }) => `${state} ${code ?? "-"}`).join() ?? "gone";
};
async function reaches(name: string, state: string): Promise<void> {
  for (let i = 0; i < 100 && (await stateOn(name)) !== state; i += 1) await Bun.sleep(20);
  expect(await stateOn(name)).toBe(state);
}

beforeAll(async () => {
  api = await startLiveApi({ LOG_LEVEL: "debug" });
  admin = (await api.signIn(LIVE_ADMIN)).who;
  await ok(admin, "PUT", "/account/settings", { teams: true });
  const org = String((await ok(admin, "POST", "/api/auth/organization/create", { name: "Alpha", slug: "alpha" })).id);
  await ok(admin, "POST", "/api/auth/organization/set-active", { organizationId: org });
  const added = await api.signIn("member@example.com");
  member = added.who;
  await ok(admin, "POST", "/account/org-member", { organizationId: org, userId: added.id, role: "member" });
  await ok(member, "POST", "/api/auth/organization/set-active", { organizationId: org });
  key = { "x-api-key": String((await ok(admin, "POST", "/account/api-keys", { name: "admin key", tier: "admin", scopes: [] })).key) };
}, 30_000);
afterAll(async () => { await api?.stop(); });

describe("delivery over a real connection", () => {
  it("[TC-PDHOST-099] reaches the agent after its welcome, follows a replaced value, and leaves the value nowhere else", async () => {
    const { id, token } = await hostWithToken("one");
    const made = await make("live-one", id);
    const agent = new FakeAgent(id, { env: true, file: false });
    const socket = await api.connectAgent(token, { ability: agent.ability!, take: (list) => agent.take(list) });
    await reaches("live-one", "applied -");
    expect([...agent.kept.values()].map(({ value }) => value)).toEqual([SENTINEL]);
    await ok(admin, "PUT", `/host-credentials/${String(made.id)}`, { value: `${SENTINEL}-2`, targets: [{ hostId: id }] });
    expect(await until(() => agent.kept.get(String(made.id))?.value === `${SENTINEL}-2`)).toBe(true);
    await reaches("live-one", "applied -");
    const applied = await ok(admin, "POST", `/host-credentials/${String(made.id)}/apply`, { hostId: id });
    expect(applied).toMatchObject({ id: made.id, name: "live-one", hosts: [{ hostId: id, label: "one", state: "applied", applied: "current" }] });
    expect(await until(() => agent.lists.length === 3)).toBe(true);
    socket.close();
    const answers = [applied, await ok(admin, "GET", "/host-credentials"), await ok(admin, "GET", `/hosts/${id}/credentials`), await ok(admin, "GET", "/audit?limit=100").catch(() => ({}))];
    expect(leaksOf(JSON.stringify(answers))).toEqual([]);
    expect(leaksOf(api.logs())).toEqual([]);
    expect(leaksOf(await databaseBytes(dirname(api.databaseFile)))).toEqual([]);
  });

  it("[TC-PDHOST-100] an agent that says nothing of credentials is asked to be updated and is sent no list", async () => {
    const { id, token } = await hostWithToken("two");
    await make("live-two", id);
    const socket = await api.connectAgent(token);
    await reaches("live-two", "failed AGENT_UPDATE_REQUIRED");
    socket.close();
  });

  it("[TC-PDHOST-100] a connection that only checks an update is sent nothing", async () => {
    const { id, token } = await hostWithToken("three");
    await make("live-three", id);
    const agent = new FakeAgent(id, { env: true, file: false });
    const socket = await api.connectAgent(token, { ability: agent.ability!, take: (list) => agent.take(list) }, { verify: true });
    await Bun.sleep(300);
    expect([agent.lists, await stateOn("live-three")]).toEqual([[], "waiting -"]);
    socket.close();
  });

  it("[TC-PDHOST-087] the names on a host are the administrator's alone, and so is asking for them again", async () => {
    const { id, token } = await hostWithToken("four");
    const made = await make("live-four", id);
    const agent = new FakeAgent(id, { env: true, file: false });
    const socket = await api.connectAgent(token, { ability: agent.ability!, take: (list) => agent.take(list) });
    await reaches("live-four", "applied -");
    const names = `/hosts/${id}/credentials`;
    expect(await ok(admin, "GET", names)).toMatchObject({ credentials: [{ id: made.id, name: "live-four", kind: "env", state: "applied" }], leftBehind: [] });
    const refused = [await api.ask(member, "GET", names), await api.ask(key, "GET", names)];
    expect(refused.map(({ code }) => code)).toEqual(["FLEET_ADMIN_REQUIRED", "CREDENTIAL_PERSON_REQUIRED"]);
    expect(JSON.stringify(refused)).not.toContain("live-four");
    const again = `/host-credentials/${String(made.id)}/apply`;
    expect([(await api.ask(member, "POST", again, {})).code, (await api.ask(key, "POST", again, {})).code]).toEqual(["FLEET_ADMIN_REQUIRED", "CREDENTIAL_PERSON_REQUIRED"]);
    expect((await api.ask(admin, "POST", again, { hostId: "nowhere" })).status).toBe(400);
    // Connected, it gives everything up first.
    expect(await ok(admin, "DELETE", `/hosts/${id}`)).toEqual({ id, label: "four" });
    expect(agent.kept.size).toBe(0);
    socket.close();
  });

  it("[TC-PDHOST-109] deleting a host that is away tells a person what stays, and a key only that it is deleted", async () => {
    for (const [name, who] of [["live-five", admin], ["live-six", key]] as const) {
      const { id, token } = await hostWithToken(name);
      await make(name, id);
      const agent = new FakeAgent(id, { env: true, file: false });
      const socket = await api.connectAgent(token, { ability: agent.ability!, take: (list) => agent.take(list) });
      await reaches(name, "applied -");
      socket.close();
      for (let i = 0; i < 100; i += 1) {
        if (((await ok(admin, "GET", `/hosts/${id}/credentials`)).leftBehind as string[]).length > 0) break;
        await Bun.sleep(20);
      }
      expect(await ok(admin, "GET", `/hosts/${id}/credentials`)).toMatchObject({ leftBehind: [name] });
      const answer = await ok(who, "DELETE", `/hosts/${id}`);
      expect(answer).toEqual({ id, label: name, ...(who === admin ? { credentialsLeft: [name] } : {}) });
    }
  });
});
