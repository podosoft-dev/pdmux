import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { AiCliInstallList } from "@pdmux/core";
import { LIVE_ADMIN, startLiveApi, until, type LiveApi, type Who } from "../testing/live-api";
import { FakeAgent } from "./ai-cli-installs.fixture";
import { VERSIONS } from "./vendor-answers.fixture";

/** AI CLI installs asked of the running API: who may, what is taken, what the audit log keeps, and a real connection. */

const V = VERSIONS.claude;
let api: LiveApi;
let admin: Who;
let member: Who;
let stranger: Who;
const keys = {} as Record<"read" | "write" | "admin", Who>;

async function ok(who: Who, method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
  const answer = await api.ask(who, method, path, body);
  if (answer.status < 200 || answer.status > 299) throw new Error(`${method} ${path}: ${answer.status} ${answer.code}`);
  return answer.body;
}
async function hostWithToken(label: string, tags: string[]): Promise<{ id: string; token: string }> {
  const id = String((await ok(admin, "POST", "/hosts", { label, tags })).id);
  return { id, token: String((await ok(admin, "POST", `/hosts/${id}/tokens`, { name: "test" })).token) };
}
const list = async (who: Who = admin): Promise<AiCliInstallList> => (await ok(who, "GET", "/ai-cli-installs")) as unknown as AiCliInstallList;
const stateOn = async (hostId: string): Promise<string> => {
  const host = (await list()).installs.flatMap(({ hosts }) => hosts).find((one) => one.hostId === hostId);
  return host ? `${host.state} ${host.code ?? "-"}` : "gone";
};
async function reaches(hostId: string, state: string): Promise<void> {
  for (let i = 0; i < 100 && (await stateOn(hostId)) !== state; i += 1) await Bun.sleep(20);
  expect(await stateOn(hostId)).toBe(state);
}

beforeAll(async () => {
  api = await startLiveApi({ LOG_LEVEL: "debug" });
  admin = (await api.signIn(LIVE_ADMIN)).who;
  await ok(admin, "PUT", "/account/settings", { teams: true });
  const org = String((await ok(admin, "POST", "/api/auth/organization/create", { name: "Alpha", slug: "alpha" })).id);
  await ok(admin, "POST", "/api/auth/organization/set-active", { organizationId: org });
  const added = await api.signIn("member@example.com");
  member = added.who;
  await ok(admin, "POST", "/account/org-member", { organizationId: org, userId: added.id, role: "admin" });
  await ok(member, "POST", "/api/auth/organization/set-active", { organizationId: org });
  stranger = (await api.signIn("stranger@example.com")).who;
  for (const tier of ["read", "write", "admin"] as const) keys[tier] = { "x-api-key": String((await ok(admin, "POST", "/account/api-keys", { name: `${tier} key`, tier, scopes: [] })).key) };
}, 30_000);
afterAll(async () => { await api?.stop(); });

describe("AI CLI installs over HTTP", () => {
  it("[TC-PDHOST-117] takes a version and where it goes, and no script, address or command", async () => {
    const at = "/ai-cli-installs/claude";
    const good = { version: V, targets: [{ tag: "nowhere" }] };
    for (const extra of [{ script: "echo x" }, { url: "https://example.com/x" }, { command: "sh" }, { files: [] }, { digest: "sha256:00" }, { launcher: { args: ["-x"] } }]) {
      const answer = await api.ask(admin, "PUT", at, { ...good, ...extra });
      expect([Object.keys(extra), answer.status, answer.code]).toEqual([Object.keys(extra), 400, "VALIDATION_ERROR"]);
    }
    expect((await api.ask(admin, "PUT", at, { ...good, targets: [{ tag: "a", command: "sh" }] })).code).toBe("VALIDATION_ERROR");
    for (const version of ["latest", "2.1.357 ", "../2.1.357", "2.1.117"]) expect([version, (await api.ask(admin, "PUT", at, { ...good, version })).code]).toEqual([version, "AI_CLI_INVALID"]);
    expect((await api.ask(admin, "PUT", at, { ...good, version: "9.9.999" })).code).toBe("AI_CLI_VERSION_UNKNOWN");
    for (const other of ["agy", "gemini"]) expect((await api.ask(admin, "PUT", `/ai-cli-installs/${other}`, good)).code).toBe("AI_CLI_UNKNOWN");
    expect(await list()).toEqual({ installs: [], removing: [] });
  });

  it("[TC-PDHOST-119] a member and a key of every tier read it and change nothing; another account finds nothing", async () => {
    await ok(admin, "PUT", "/ai-cli-installs/claude", { version: V, targets: [{ tag: "nowhere" }] });
    for (const who of [member, keys.read, keys.write, keys.admin]) expect((await list(who)).installs.map(({ programId, version, checkedBy }) => [programId, version, checkedBy])).toEqual([["claude", V, "signature"]]);
    const asks: [string, string, unknown?][] = [
      ["PUT", "/ai-cli-installs/claude", { version: V, targets: [] }],
      ["POST", "/ai-cli-installs/claude/apply", {}],
      ["DELETE", "/ai-cli-installs/claude"],
    ];
    for (const [method, path, body] of asks) {
      expect([method, (await api.ask(member, method, path, body)).code]).toEqual([method, "FLEET_ADMIN_REQUIRED"]);
      for (const tier of ["write", "admin"] as const) expect([method, tier, (await api.ask(keys[tier], method, path, body)).code]).toEqual([method, tier, "AI_CLI_PERSON_REQUIRED"]);
      expect([method, (await api.ask(keys.read, method, path, body)).status]).toEqual([method, 403]);
      expect([method, (await api.ask({}, method, path, body)).status]).toEqual([method, 401]);
    }
    expect(await list(stranger)).toEqual({ installs: [], removing: [] });
    for (const [method, path] of [["DELETE", "/ai-cli-installs/claude"], ["POST", "/ai-cli-installs/claude/apply"]] as const) {
      const answer = await api.ask(stranger, method, path, {});
      expect([method, answer.status, answer.code]).toEqual([method, 404, "AI_CLI_NOT_SET"]);
    }
    expect((await list()).installs[0]!.targets).toEqual([{ tag: "nowhere" }]);
  });

  it("[TC-PDHOST-119] the audit log keeps the version before and after", async () => {
    await ok(admin, "PUT", "/ai-cli-installs/opencode", { version: VERSIONS.opencode, targets: [] });
    await ok(admin, "PUT", "/ai-cli-installs/opencode", { version: VERSIONS.opencode, targets: [{ tag: "later" }] });
    await ok(admin, "DELETE", "/ai-cli-installs/opencode");
    const entries = Object.values(await ok(admin, "GET", "/audit-logs?limit=100")) as unknown as { action: string; targetId: string; metadata: { before: unknown; after: unknown } }[];
    const kept = entries.filter(({ targetId }) => targetId === "opencode").map(({ action, metadata }) => [action, metadata.before, metadata.after]);
    expect(kept.reverse()).toEqual([["ai-cli.set", null, VERSIONS.opencode], ["ai-cli.set", VERSIONS.opencode, VERSIONS.opencode], ["ai-cli.remove", VERSIONS.opencode, null]]);
  });
});

describe("AI CLI installs over a real connection", () => {
  it("[TC-PDHOST-121] reaches the agent, follows a tag given later, and is taken back", async () => {
    const { id, token } = await hostWithToken("one", []);
    const agent = new FakeAgent(id, true);
    const socket = await api.connectAgent(token, undefined, { aiClis: (sent) => agent.take(sent) });
    expect(await until(() => agent.lists.length > 0)).toBe(true);
    expect(agent.lists[0]!.items).toEqual([]);
    await ok(admin, "PUT", "/ai-cli-installs/claude", { version: V, targets: [{ tag: "live" }] });
    await ok(admin, "PATCH", `/hosts/${id}`, { tags: ["live"] });
    await reaches(id, "installed -");
    expect(agent.has.get("claude")?.version).toBe(V);
    const lists = agent.lists.length;
    expect(await ok(admin, "POST", "/ai-cli-installs/claude/apply", { hostId: id })).toMatchObject({ programId: "claude", hosts: [{ hostId: id, state: "installed", version: V }] });
    expect(await until(() => agent.lists.length > lists)).toBe(true);
    expect(agent.fetched).toEqual([`claude ${V}`]);
    await ok(admin, "PATCH", `/hosts/${id}`, { tags: [] });
    await reaches(id, "gone");
    expect(agent.has.size).toBe(0);
    socket.close();
  });

  it("[TC-PDHOST-121] an agent from before them, and a connection that only checks an update, are sent nothing", async () => {
    await ok(admin, "PUT", "/ai-cli-installs/claude", { version: V, targets: [{ tag: "live" }] });
    const old = await hostWithToken("two", ["live"]);
    const before = await api.connectAgent(old.token);
    await reaches(old.id, "failed AGENT_UPDATE_REQUIRED");
    expect(before.seen).not.toContain("aiClis");
    before.close();
    const checked = await hostWithToken("three", ["live"]);
    const agent = new FakeAgent(checked.id, true);
    const verify = await api.connectAgent(checked.token, undefined, { verify: true, aiClis: (sent) => agent.take(sent) });
    await Bun.sleep(300);
    expect([agent.lists, verify.seen.includes("aiClis"), await stateOn(checked.id)]).toEqual([[], false, "waiting -"]);
    verify.close();
  });
});
