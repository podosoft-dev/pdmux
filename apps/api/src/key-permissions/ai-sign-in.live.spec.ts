import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { dirname } from "node:path";
import { FakeAgent as InstallingAgent } from "../ai-cli-installs/ai-cli-installs.fixture";
import { VERSIONS } from "../ai-cli-installs/vendor-answers.fixture";
import { databaseBytes } from "../host-credentials/host-credentials.fixture";
import { CODE, PAGE, signInHost } from "../host-credentials/sign-in-host.fixture";
import { LIVE_ADMIN, startLiveApi, until, type LiveApi, type Who } from "../testing/live-api";
import { AT, keyDoors, type Json, type Key, type KeyDoors, type Said } from "./key-doors.fixture";

/** What `hosts:ai-sign-in` lets an API key do, asked of the running API over REST and MCP. No real CLI signs in. */

const START = "host_ai_sign_in_start";
const GET = "host_ai_sign_in_get";
const CANCEL = "host_ai_sign_in_cancel";
const PROGRAM = { program: "codex" };
let api: LiveApi;
let owner: Who;
let doors: KeyDoors;
const at = (hostId: string, id?: string): string => `/hosts/${hostId}/sign-ins${id ? `/${id}` : ""}`;

/** The three things at one door, with one kind of answer. */
interface Door { name: string; start(key: Key, hostId: string): Promise<Said>; get(key: Key, hostId: string, id: string): Promise<Said>; cancel(key: Key, hostId: string, id: string): Promise<Said> }
const REST: Door = {
  name: "REST",
  start: (key, hostId) => doors.rest(key, "POST", at(hostId), PROGRAM),
  get: (key, hostId, id) => doors.rest(key, "GET", at(hostId, id)),
  cancel: (key, hostId, id) => doors.rest(key, "DELETE", at(hostId, id)),
};
const MCP: Door = {
  name: "MCP",
  start: async (key, hostId) => {
    const said = await doors.tool(key, START, { hostId, ...PROGRAM, confirm: true });
    return said.code === null && said.status === 200 ? { ...said, body: said.body.result as Json } : said;
  },
  get: (key, hostId, signInId) => doors.tool(key, GET, { hostId, signInId }),
  cancel: (key, hostId, signInId) => doors.tool(key, CANCEL, { hostId, signInId }),
};
const DOORS = [REST, MCP];
/** What is not the same for two sign-ins. */
const steady = ({ id: _id, expiresAt: _expiresAt, ...rest }: Json): Json => rest;

async function shows(door: Door, key: Key, hostId: string, id: string, state: string): Promise<Json> {
  let { body } = await door.get(key, hostId, id);
  for (let i = 0; i < 150 && body.state !== state; i += 1) {
    await Bun.sleep(20);
    ({ body } = await door.get(key, hostId, id));
  }
  return body;
}

beforeAll(async () => {
  api = await startLiveApi({ LOG_LEVEL: "debug", SHUTDOWN_TIMEOUT: "2" });
  owner = (await api.signIn(LIVE_ADMIN)).who;
  doors = keyDoors(api, owner);
  await doors.ok(owner, "PUT", "/fleet/settings", { mcpUserTokens: true });
}, 60_000);
afterAll(async () => { await api?.stop(); });

describe("a key with hosts:ai-sign-in", () => {
  it("[TC-PDMCP-408] [TC-PDMCP-411] starts, sees and gives up a sign-in over REST and MCP with one answer; the code is in the key's answer alone", async () => {
    const host = await signInHost(api, owner, "sign-in box");
    const key = await doors.makeKey();
    const held = await doors.give(key, "hosts:ai-sign-in");
    const all: Json[][] = [];
    for (const door of DOORS) {
      const started = await door.start(key, host.id);
      const id = String(started.body.id);
      const waiting = await shows(door, key, host.id, id, "waiting");
      // The other door shows the same one.
      for (const each of DOORS) expect([each.name, (await each.get(key, host.id, id)).body]).toEqual([each.name, waiting]);
      const given = await door.cancel(key, host.id, id);
      expect(await until(() => host.jobs.size === 0)).toBe(true);
      const second = String((await door.start(key, host.id)).body.id);
      await shows(door, key, host.id, second, "waiting");
      host.exits(second, 0);
      all.push([started.body, waiting, given.body, await shows(door, key, host.id, second, "signed-in")].map(steady));
    }
    const base = { hostId: host.id, program: "codex", userCode: null, url: null, code: null, apiKey: { id: key.id, name: key.name } };
    expect(all[0]).toEqual([
      { ...base, state: "preparing" }, { ...base, state: "waiting", userCode: CODE, url: PAGE },
      { ...base, state: "failed", code: "SIGN_IN_CANCELLED" }, { ...base, state: "signed-in" },
    ]);
    expect(all[1]).toEqual(all[0]!);

    await Bun.sleep(400);
    const used = { permission: { id: held.id, name: "hosts:ai-sign-in" } };
    const byKey = { apiKey: { id: key.id, name: key.name }, ...used };
    expect(doors.audits("host.sign-in.start")).toMatchObject([byKey, byKey]);
    expect(doors.audits("host.sign-in.end")).toMatchObject([
      { ...byKey, code: "SIGN_IN_CANCELLED", cancelledBy: "key" }, { ...byKey, state: "signed-in" }, { ...byKey, code: "SIGN_IN_CANCELLED", cancelledBy: "key" }, { ...byKey, state: "signed-in" },
    ]);
    expect(doors.audits(`mcp.tool.${START}`)).toMatchObject([{ keyName: key.name, confirmed: true, ...used }, { keyName: key.name, confirmed: true, ...used }]);
    expect(doors.audits(`mcp.tool.${CANCEL}`)).toMatchObject([{ keyName: key.name, ...used }]);
    const database = await databaseBytes(dirname(api.databaseFile));
    expect(database.includes(`mcp.tool.${START}`)).toBe(true);
    // The log has the requests, so what is searched is really what was written.
    expect(api.logs()).toContain("sign-ins");
    for (const [where, text] of [["log", api.logs()], ["database", database]] as const) expect([where, ...[CODE, "7Z9XK", PAGE].map((secret) => text.includes(secret))]).toEqual([where, false, false, false]);
    host.close();
  }, 30_000);

  it("[TC-PDMCP-409] is refused without it, with another one, after its end and with too low a tier, and told which is missing", async () => {
    const host = await signInHost(api, owner, "refusing box");
    const key = await doors.makeKey();
    const refused = async (when: string): Promise<void> => {
      const said: [string, Said][] = [[START, await doors.tool(key, START, { hostId: host.id, ...PROGRAM })]];
      for (const door of DOORS) said.push([`${door.name} start`, await door.start(key, host.id)], [`${door.name} get`, await door.get(key, host.id, host.id)], [`${door.name} cancel`, await door.cancel(key, host.id, host.id)]);
      for (const [what, { code, text }] of said) expect([when, what, code, text.includes("missing permission: hosts:ai-sign-in")]).toEqual([when, what, "CREDENTIAL_PERSON_REQUIRED", true]);
      expect(host.jobs.size).toBe(0);
    };
    await refused("none");
    await doors.give(key, "hosts:ai-cli", "runs:override");
    await refused("another");
    const { id } = await doors.give(key, "hosts:ai-sign-in");
    for (const door of DOORS) expect([door.name, (await door.get(key, host.id, host.id)).code]).toEqual([door.name, "SIGN_IN_NOT_FOUND"]);
    // What it opens is no way to the credentials, nor to an account that is not an AI's.
    expect((await doors.rest(key, "GET", `/hosts/${host.id}/credentials`)).code).toBe("CREDENTIAL_PERSON_REQUIRED");
    expect(await doors.rest(key, "POST", at(host.id), { program: "gh" })).toMatchObject({ status: 403, code: "CREDENTIAL_PERSON_REQUIRED" });
    doors.runOut(id);
    await refused("ended");

    const low = await doors.makeKey("write");
    expect((await api.ask(owner, "POST", AT, { keyId: low.id, permissions: ["hosts:ai-sign-in"], days: 7 })).code).toBe("KEY_PERMISSION_TIER_TOO_LOW");
    expect(await REST.start(low, host.id)).toMatchObject({ status: 403, code: "CREDENTIAL_PERSON_REQUIRED" });
    expect((await MCP.start(low, host.id)).text).toMatch(/not found/);
    expect(host.jobs.size).toBe(0);
    host.close();
  }, 30_000);

  it("[TC-PDMCP-409] of a host outside its scope it hears 404 only, also while somebody signs in there", async () => {
    const other = await api.signIn("elsewhere@example.com");
    await doors.ok(owner, "POST", "/api/auth/admin/set-role", { userId: other.id, role: "admin" });
    const theirs = await signInHost(api, other.who, "theirs");
    const { id } = await doors.ok(other.who, "POST", at(theirs.id), PROGRAM);
    const key = await doors.makeKey();
    await doors.give(key, "hosts:ai-sign-in");
    expect((await doors.tool(key, START, { hostId: theirs.id, ...PROGRAM })).code).toBe("HOST_NOT_FOUND");
    for (const door of DOORS) {
      for (const said of [await door.start(key, theirs.id), await door.get(key, theirs.id, String(id)), await door.cancel(key, theirs.id, String(id))]) expect([door.name, said.code]).toEqual([door.name, "HOST_NOT_FOUND"]);
    }
    expect(theirs.jobs.size).toBe(1);
    theirs.close();
  }, 30_000);

  it("[TC-PDMCP-409] [TC-PDMCP-411] neither sees, ends nor replaces what a person or another key started, and learns neither code nor who", async () => {
    const host = await signInHost(api, owner, "shared box");
    const [key, another] = [await doors.makeKey(), await doors.makeKey()];
    for (const each of [key, another]) await doors.give(each, "hosts:ai-sign-in");
    const starters: [string, () => Promise<Json>, (id: string) => Promise<unknown>][] = [
      ["a person", () => doors.ok(owner, "POST", at(host.id), PROGRAM), (id) => doors.ok(owner, "DELETE", at(host.id, id))],
      ["another key", async () => (await REST.start(another, host.id)).body, (id) => MCP.cancel(another, host.id, id)],
    ];
    for (const [who, start, end] of starters) {
      const id = String((await start()).id);
      for (let i = 0; i < 150 && (await doors.ok(owner, "GET", at(host.id, id))).state !== "waiting"; i += 1) await Bun.sleep(20);
      const said = [await doors.tool(key, START, { hostId: host.id, ...PROGRAM })];
      for (const door of DOORS) said.push(await door.start(key, host.id), await door.get(key, host.id, id), await door.cancel(key, host.id, id));
      // An error names the address that was asked for, and the key asked with the id itself.
      for (const { code, text } of said) expect([who, code, ...[CODE, PAGE, id, another.id, another.name, LIVE_ADMIN].map((secret) => text.replaceAll(at(host.id, id), "").includes(secret))]).toEqual([who, "SIGN_IN_NOT_OWN", false, false, false, false, false, false]);
      expect([who, [...host.jobs.keys()], (await doors.ok(owner, "GET", at(host.id, id))).userCode]).toEqual([who, [id], CODE]);
      await end(id);
      expect(await until(() => host.jobs.size === 0)).toBe(true);
    }
    host.close();
  }, 30_000);

  it("[TC-PDMCP-408] a person sees and ends what their key started, and is told that a key did", async () => {
    const host = await signInHost(api, owner, "own box");
    const key = await doors.makeKey();
    await doors.give(key, "hosts:ai-sign-in");
    const id = String((await MCP.start(key, host.id)).body.id);
    await shows(MCP, key, host.id, id, "waiting");
    const apiKey = { id: key.id, name: key.name };
    const busy = await api.ask(owner, "POST", at(host.id), PROGRAM);
    expect([busy.code, busy.body.error]).toMatchObject(["SIGN_IN_BUSY", { details: { signInId: id, apiKey } }]);
    expect(await doors.ok(owner, "GET", at(host.id, id))).toMatchObject({ state: "waiting", userCode: CODE, apiKey });
    expect(await doors.ok(owner, "DELETE", at(host.id, id))).toMatchObject({ code: "SIGN_IN_CANCELLED" });
    expect((await MCP.get(key, host.id, id)).body).toMatchObject({ state: "failed", code: "SIGN_IN_CANCELLED", userCode: null });
    await Bun.sleep(300);
    expect(doors.audits("host.sign-in.end").at(-1)).toMatchObject({ signInId: id, apiKey, cancelledBy: "person" });
    host.close();
  }, 30_000);

  it("[TC-PDMCP-410] over MCP a start without confirm runs nothing, and says that the account of a host that is signed in would change", async () => {
    const agents = new Map<string, InstallingAgent>();
    const host = await signInHost(api, owner, "plan box", (sent, hostId) => {
      const agent = agents.get(hostId) ?? new InstallingAgent(hostId, true);
      agents.set(hostId, agent);
      return agent.take(sent);
    });
    const key = await doors.makeKey();
    await doors.give(key, "hosts:ai-sign-in");
    const starts = doors.audits("host.sign-in.end").length;
    const note = async (): Promise<string> => {
      const { body } = await doors.tool(key, START, { hostId: host.id, ...PROGRAM });
      expect(body).toMatchObject({ pdmux: "dry-run", confirmed: false, reversible: false, willDestroy: [{ id: host.id, label: "plan box" }], retryWith: { hostId: host.id, ...PROGRAM, confirm: true } });
      return (body.willDestroy as { note: string }[])[0]!.note;
    };
    const says = async (words: string): Promise<void> => {
      let said = await note();
      for (let i = 0; i < 100 && !said.includes(words); i += 1) { await Bun.sleep(20); said = await note(); }
      expect(said).toContain(words);
    };
    // Nothing of codex there is known before pdmux installs it.
    expect(await note()).toMatch(/does not know whether codex is signed in there\. If it is, its account would change/);
    await doors.ok(owner, "PUT", "/ai-cli-installs/codex", { version: VERSIONS.codex, targets: [{ hostId: host.id }] });
    await says("codex is already signed in there: its account would change");
    expect([host.jobs.size, doors.audits("host.sign-in.end").length]).toEqual([0, starts]);

    // Confirmed as it says: it starts, and the next plan names what would be given up.
    const { retryWith } = (await doors.tool(key, START, { hostId: host.id, ...PROGRAM })).body;
    const id = String(((await doors.tool(key, START, retryWith as Json)).body.result as Json).id);
    expect((await doors.tool(key, START, { hostId: host.id, ...PROGRAM })).body.willDestroy).toMatchObject([{ type: "ai-account" }, { type: "sign-in", id }]);
    expect(await until(() => host.jobs.size === 1)).toBe(true);
    Object.assign(host.status, { exitCode: 1, stderr: "Not logged in\n" });
    // The end of a sign-in has the CLI asked again.
    await MCP.cancel(key, host.id, id);
    await says("codex was not signed in there");
    await doors.ok(owner, "DELETE", "/ai-cli-installs/codex");
    host.close();
  }, 30_000);

  it("[TC-PDMCP-411] a server that stops has the host stop the CLI, and only the audit trail keeps that there was a sign-in", async () => {
    const host = await signInHost(api, owner, "last box");
    const key = await doors.makeKey();
    await doors.give(key, "hosts:ai-sign-in");
    const { body } = await REST.start(key, host.id);
    await shows(REST, key, host.id, String(body.id), "waiting");
    await api.end();
    expect(await until(() => host.jobs.size === 0)).toBe(true);
    expect(doors.audits("host.sign-in.end").at(-1)).toMatchObject({ signInId: body.id, code: "SIGN_IN_CANCELLED", apiKey: { id: key.id } });
    expect((await databaseBytes(dirname(api.databaseFile))).includes(CODE)).toBe(false);
  }, 30_000);
});
