import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { signInHost } from "../host-credentials/sign-in-host.fixture";
import { LIVE_ADMIN, startLiveApi, until, type LiveApi, type Who } from "../testing/live-api";
import { AT, keyDoors, type Json, type Key, type KeyDoors } from "./key-doors.fixture";

/** What ends a key's sign-in besides the key, and how many can be started, asked of the running API. No real CLI signs in. */

const PROGRAM = { program: "codex" };
let api: LiveApi;
let owner: Who;
let doors: KeyDoors;
type Host = Awaited<ReturnType<typeof signInHost>>;

beforeAll(async () => {
  api = await startLiveApi({ LOG_LEVEL: "debug", SHUTDOWN_TIMEOUT: "2" });
  owner = (await api.signIn(LIVE_ADMIN)).who;
  doors = keyDoors(api, owner);
  await doors.ok(owner, "PUT", "/fleet/settings", { mcpUserTokens: true });
}, 60_000);
afterAll(async () => { await api?.stop(); });

const at = (host: Host): string => `/hosts/${host.id}/sign-ins`;
/** A key's sign-in whose command runs on the host. */
async function running(host: Host, key: Key): Promise<string> {
  const { body } = await doors.rest(key, "POST", at(host), PROGRAM);
  expect(await until(() => host.jobs.size === 1)).toBe(true);
  return String(body.id);
}
/** The audit row of its end, once there is one. */
async function endOf(id: string): Promise<Json | undefined> {
  const row = (): Json | undefined => doors.audits("host.sign-in.end").find(({ signInId }) => signInId === id);
  for (let i = 0; i < 50 && !row(); i += 1) await Bun.sleep(20);
  return row();
}

describe("a key's sign-in", () => {
  it("[TC-PDMCP-459] ends at once when the permission is taken back, and at the next look when its time is over or the key is deleted", async () => {
    const host = await signInHost(api, owner, "ending box");
    const key = await doors.makeKey();
    // Given for something else and taken back: the sign-in goes on.
    const { id: other } = await doors.give(key, "hosts:ai-cli");
    const first = await doors.give(key, "hosts:ai-sign-in");
    const taken = await running(host, key);
    await doors.ok(owner, "DELETE", `${AT}/${other}`);
    expect(await doors.ok(owner, "GET", `${at(host)}/${taken}`)).toMatchObject({ code: null });
    await doors.ok(owner, "DELETE", `${AT}/${first.id}`);
    expect(await doors.ok(owner, "GET", `${at(host)}/${taken}`)).toMatchObject({ state: "failed", code: "KEY_PERMISSION_GONE", userCode: null });
    expect(await until(() => host.jobs.size === 0)).toBe(true);
    expect(await endOf(taken)).toMatchObject({ code: "KEY_PERMISSION_GONE", apiKey: { id: key.id }, permission: { id: first.id } });

    const second = await doors.give(key, "hosts:ai-sign-in");
    const over = await running(host, key);
    doors.runOut(second.id);
    for (let i = 0; i < 700 && host.jobs.size > 0; i += 1) await Bun.sleep(20);
    expect([host.jobs.size, await endOf(over)]).toMatchObject([0, { code: "KEY_PERMISSION_GONE", permission: { id: second.id } }]);

    await doors.give(key, "hosts:ai-sign-in");
    const deleted = await running(host, key);
    await doors.ok(owner, "DELETE", `/account/api-keys/${key.id}`);
    for (let i = 0; i < 700 && host.jobs.size > 0; i += 1) await Bun.sleep(20);
    expect([host.jobs.size, await endOf(deleted)]).toMatchObject([0, { code: "KEY_GONE", apiKey: { id: key.id } }]);
    host.close();
  }, 60_000);

  it("[TC-PDMCP-458] is one of ten in ten minutes of its person, over REST and MCP together, and the next answer says when to try again", async () => {
    // A person of their own: what the test above started is counted for the owner.
    const boss = await api.signIn("counted@example.com");
    await doors.ok(owner, "POST", "/api/auth/admin/set-role", { userId: boss.id, role: "admin" });
    const own = keyDoors(api, boss.who);
    await own.ok(boss.who, "PUT", "/fleet/settings", { mcpUserTokens: true });
    const host = await signInHost(api, boss.who, "counted box");
    const keys = [await own.makeKey(), await own.makeKey()];
    for (const key of keys) await own.give(key, "hosts:ai-sign-in");
    const start = (i: number) => i % 2 === 0
      ? own.rest(keys[0]!, "POST", at(host), PROGRAM)
      : own.tool(keys[1]!, "host_ai_sign_in_start", { hostId: host.id, ...PROGRAM, confirm: true });
    for (let i = 0; i < 10; i += 1) {
      const { code, body } = await start(i);
      expect([i, code]).toEqual([i, null]);
      await own.ok(boss.who, "DELETE", `${at(host)}/${String((i % 2 === 0 ? body : (body.result as Json)).id)}`);
      expect(await until(() => host.jobs.size === 0)).toBe(true);
    }
    for (const i of [0, 1]) {
      const said = await start(i);
      const seconds = Number(/Try again in (\d+) seconds/.exec(said.text)?.[1]);
      expect([i, said.code, seconds > 500 && seconds <= 600]).toEqual([i, "RATE_LIMIT_EXCEEDED", true]);
    }
    const byHand = await fetch(`http://127.0.0.1:${api.port}${at(host)}`, { method: "POST", headers: { ...boss.who, "content-type": "application/json" }, body: JSON.stringify(PROGRAM) });
    expect([byHand.status, Number(byHand.headers.get("retry-after")) > 500, host.jobs.size]).toEqual([429, true, 0]);
    host.close();
  }, 30_000);
});
