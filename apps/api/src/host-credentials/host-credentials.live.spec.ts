import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { dirname } from "node:path";
import { LIVE_ADMIN, startLiveApi, type LiveApi, type Who } from "../testing/live-api";
import { databaseBytes, leaksOf, SENTINEL } from "./host-credentials.fixture";

/** Host credentials asked of the running API: who may, and what is left behind. */

const NOWHERE = "00000000-0000-4000-8000-000000000000";
let api: LiveApi;
let admin: Who;
let member: Who;
let stranger: Who;
const keys = {} as Record<"read" | "write" | "admin", Who>;
let memberKey: Who;

async function ok(who: Who, method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
  const answer = await api.ask(who, method, path, body);
  if (answer.status < 200 || answer.status > 299) throw new Error(`${method} ${path}: ${answer.status} ${answer.code}`);
  return answer.body;
}
const key = async (who: Who, tier: string): Promise<Who> => ({ "x-api-key": String((await ok(who, "POST", "/account/api-keys", { name: `${tier} key`, tier, scopes: [] })).key) });
const credential = (name: string, target: string, more: Record<string, unknown> = {}) => ({ name, kind: "env", target, value: SENTINEL, targets: [{ tag: "vault" }], ...more });

beforeAll(async () => {
  api = await startLiveApi({ LOG_LEVEL: "debug" });
  admin = (await api.signIn(LIVE_ADMIN)).who;
  await ok(admin, "PUT", "/account/settings", { teams: true });
  const org = String((await ok(admin, "POST", "/api/auth/organization/create", { name: "Alpha", slug: "alpha" })).id);
  const open = (who: Who) => ok(who, "POST", "/api/auth/organization/set-active", { organizationId: org });
  await open(admin);
  const added = await api.signIn("member@example.com");
  member = added.who;
  await ok(admin, "POST", "/account/org-member", { organizationId: org, userId: added.id, role: "admin" });
  await open(member);
  stranger = (await api.signIn("stranger@example.com")).who;
  for (const tier of ["read", "write", "admin"] as const) keys[tier] = await key(admin, tier);
  memberKey = await key(member, "write");
}, 30_000);
afterAll(async () => { await api?.stop(); });

describe("host credentials over HTTP", () => {
  it("[TC-PDHOST-087] a member, an organization's own administrator role and a key of every tier are refused, reading included", async () => {
    const { id } = await ok(admin, "POST", "/host-credentials", credential("held", "HELD"));
    const asks: [string, string, unknown?][] = [
      ["GET", "/host-credentials"],
      ["POST", "/host-credentials", credential("mine", "MINE")],
      ["PUT", `/host-credentials/${String(id)}`, { targets: [] }],
      ["DELETE", `/host-credentials/${String(id)}`],
      // Refused before it is looked up, so the answer does not say whether it exists.
      ["DELETE", `/host-credentials/${NOWHERE}`],
    ];
    for (const [method, path, body] of asks) {
      expect([method, path, (await api.ask(member, method, path, body)).code]).toEqual([method, path, "FLEET_ADMIN_REQUIRED"]);
      for (const who of [keys.write, keys.admin, memberKey]) expect([method, path, (await api.ask(who, method, path, body)).code]).toEqual([method, path, "CREDENTIAL_PERSON_REQUIRED"]);
      expect([method, path, (await api.ask(keys.read, method, path, body)).status]).toEqual([method, path, 403]);
      expect([method, path, (await api.ask({}, method, path, body)).status]).toEqual([method, path, 401]);
    }
    expect((await api.ask(keys.read, "GET", "/host-credentials")).code).toBe("CREDENTIAL_PERSON_REQUIRED");
    // A person alone manages their own scope, and sees nothing of the organization's.
    expect(await ok(stranger, "GET", "/host-credentials")).toEqual({ credentials: [], withdrawing: [] });
    expect((await api.ask(stranger, "DELETE", `/host-credentials/${String(id)}`)).code).toBe("CREDENTIAL_NOT_FOUND");
    expect(((await ok(admin, "GET", "/host-credentials")).credentials as { name: string }[]).map(({ name }) => name)).toEqual(["held"]);
    await ok(admin, "DELETE", `/host-credentials/${String(id)}`);
  });

  it("[TC-PDHOST-084] no answer, refusal, audit entry, log line or database file holds the value", async () => {
    await ok(admin, "POST", "/hosts", { label: "vault-1", tags: ["vault"] });
    const answers: unknown[] = [];
    const say = async (method: string, path: string, body?: unknown): Promise<Record<string, unknown>> => {
      const answer = await api.ask(admin, method, path, body);
      answers.push(answer);
      return answer.body;
    };
    const { id } = await say("POST", "/host-credentials", credential("gh", "GH_TOKEN"));
    const at = `/host-credentials/${String(id)}`;
    await say("PUT", at, { value: `${SENTINEL}-2`, targets: [{ tag: "vault" }] });
    await say("PUT", at, { targets: [{ tag: "vault" }] });
    const refused = answers.length;
    await say("POST", "/host-credentials", credential("gh", "GH_TOKEN"));
    await say("POST", "/host-credentials", credential("bad", "PATH"));
    await say("POST", "/host-credentials", credential("nul", "NUL", { value: `${SENTINEL}\0` }));
    await say("POST", "/host-credentials", credential("list", "LIST", { value: [SENTINEL] }));
    await say("POST", "/host-credentials", credential("deep", "DEEP", { value: undefined, extra: { value: SENTINEL } }));
    await say("PUT", at, { value: SENTINEL, targets: [{ hostId: NOWHERE }] });
    expect(answers.slice(refused).map((answer) => (answer as { status: number }).status)).toEqual([409, 400, 400, 400, 400, 404]);
    // A body that is not JSON: the parser must not quote it.
    const broken = await fetch(`http://127.0.0.1:${api.port}/host-credentials`, {
      method: "POST", headers: { ...admin, origin: "http://127.0.0.1:5001", "content-type": "application/json" }, body: `{"name":"x","value":"${SENTINEL}"`,
    });
    expect(broken.status).toBe(400);
    answers.push(await broken.text());
    await say("GET", "/host-credentials");
    await say("DELETE", at);
    const audit = await ok(admin, "GET", "/audit-logs?limit=100");
    const actions = JSON.stringify(audit);
    for (const action of ["create", "replace", "update", "delete"]) expect([action, actions.includes(`host-credential.${action}`)]).toEqual([action, true]);
    expect(leaksOf(JSON.stringify(answers))).toEqual([]);
    expect(leaksOf(actions)).toEqual([]);
    await Bun.sleep(100);
    expect(api.logs()).not.toBe("\n");
    expect(leaksOf(api.logs())).toEqual([]);
    const stored = await databaseBytes(dirname(api.databaseFile));
    expect(stored.includes("host-credential.replace")).toBe(true);
    expect(leaksOf(stored)).toEqual([]);
  });
});
