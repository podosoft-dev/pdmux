import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { LIVE_ADMIN, LIVE_PAGE, startLiveApi, until, type LiveApi, type LiveTerminal, type Who } from "../testing/live-api";
import { ACCESS_ENDED_CLOSE, ACCESS_ENDED_REASON } from "./terminal-access";

/**
 * A terminal that is already open, when the person who opened it may no longer use it. Asked of the
 * running API with real accounts, organizations and logins; only the host's agent is a stand-in.
 */

const ENDED = { code: ACCESS_ENDED_CLOSE, reason: ACCESS_ENDED_REASON };
setDefaultTimeout(20_000);
let api: LiveApi;
let owner: Who;
let count = 0;

interface Place { org: string; host: string; seen: string[] }

beforeAll(async () => {
  api = await startLiveApi();
  owner = (await api.signIn(LIVE_ADMIN)).who;
}, 30_000);
afterAll(async () => { await api?.stop(); });

async function ok(who: Who, method: string, path: string, body?: unknown): Promise<Record<string, unknown>> {
  const answer = await api.ask(who, method, path, body);
  if (answer.status >= 300 || answer.status === 0) throw new Error(`${method} ${path}: ${answer.status} ${answer.code}`);
  return answer.body;
}
const open = (who: Who, organizationId: string | null): Promise<unknown> => ok(who, "POST", "/api/auth/organization/set-active", { organizationId });

/** A host with an agent, in an organization of its own or (without one) among the person's own. */
async function place(who: Who, inOrganization: boolean): Promise<Place> {
  const name = `place-${++count}`;
  const org = inOrganization ? String((await ok(owner, "POST", "/api/auth/organization/create", { name, slug: name })).id) : "";
  if (inOrganization) await open(who, org);
  const host = String((await ok(who, "POST", "/hosts", { label: name })).id);
  const token = (await ok(who, "POST", `/hosts/${host}/tokens`, { name })).token;
  return { org, host, seen: (await api.connectAgent(String(token))).seen };
}
async function newcomer(): Promise<{ id: string; email: string; who: Who }> {
  const email = `person-${++count}@example.com`;
  return { ...(await api.signIn(email)), email };
}
async function join(org: string, userId: string): Promise<void> {
  await ok(owner, "POST", "/account/org-member", { organizationId: org, userId, role: "member" });
}
async function remove(org: string, email: string): Promise<void> {
  await ok(owner, "POST", "/api/auth/organization/remove-member", { organizationId: org, memberIdOrEmail: email });
}
/** Opens a terminal, opens a pane in it and types, and waits until that reached the host. */
async function working(who: Who, at: Place): Promise<LiveTerminal> {
  const terminal = await api.openTerminal(who, at.host);
  expect(terminal.opened).toBe(true);
  expect(await types(terminal, at, "first")).toBe(true);
  return terminal;
}
let panes = 0;
async function types(terminal: LiveTerminal, at: Place, text: string): Promise<boolean> {
  const termId = `t${++panes}`;
  const data = `${text}-${termId}`;
  terminal.send({ type: "open", termId, target: { kind: "session", session: "main", cols: 80, rows: 24 } });
  terminal.send({ type: "input", termId, data });
  return until(() => at.seen.includes(`input ${data}`), 1_000);
}
/** The server has asked about every open terminal, and had time to close them. */
async function swept(): Promise<void> { api.sweep(); await Bun.sleep(400); }

describe("an open terminal whose person lost access", () => {
  it("[TC-PDAUTO-218][TC-PDAUTO-224] ends when they are removed from the organization, and the host only sees a viewer leave", async () => {
    const at = await place(owner, true);
    const person = await newcomer();
    await join(at.org, person.id);
    await open(person.who, at.org);
    const terminal = await working(person.who, at);
    at.seen.length = 0;
    await remove(at.org, person.email);
    expect(await until(() => terminal.closed !== null)).toBe(true);
    expect(terminal.closed).toEqual(ENDED);
    // The pane's own frame for a closed tab, and nothing that ends or types into the session.
    expect(await until(() => at.seen.length > 0)).toBe(true);
    expect(at.seen).toEqual(["close"]);
    expect((await api.openTerminal(person.who, at.host)).opened).toBe(false);
  });

  it("[TC-PDAUTO-219] leaves their terminals in another organization and on their own hosts", async () => {
    const gone = await place(owner, true);
    const stays = await place(owner, true);
    const person = await newcomer();
    const mine = await place(person.who, false);
    await join(gone.org, person.id);
    await join(stays.org, person.id);
    const own = await working(person.who, mine);
    await open(person.who, stays.org);
    const other = await working(person.who, stays);
    await open(person.who, gone.org);
    const lost = await working(person.who, gone);
    await remove(gone.org, person.email);
    expect(await until(() => lost.closed !== null)).toBe(true);
    await swept();
    expect([own.closed, other.closed]).toEqual([null, null]);
    expect(await types(own, mine, "still")).toBe(true);
    expect(await types(other, stays, "still")).toBe(true);
  });

  it("[TC-PDAUTO-220] leaves the terminals of everybody who is still in the organization", async () => {
    const at = await place(owner, true);
    const [leaves, remains] = [await newcomer(), await newcomer()];
    for (const { id, who } of [leaves, remains]) { await join(at.org, id); await open(who, at.org); }
    const gone = await working(leaves.who, at);
    const kept = [await working(remains.who, at), await working(owner, at)];
    await remove(at.org, leaves.email);
    expect(await until(() => gone.closed !== null)).toBe(true);
    await swept();
    expect(kept.map((terminal) => terminal.closed)).toEqual([null, null]);
    for (const terminal of kept) expect(await types(terminal, at, "still")).toBe(true);
  });

  it("[TC-PDAUTO-221] ends for everybody when the organization is deleted", async () => {
    const at = await place(owner, true);
    const person = await newcomer();
    await join(at.org, person.id);
    await open(person.who, at.org);
    const terminals = [await working(person.who, at), await working(owner, at)];
    await ok(owner, "POST", "/api/auth/organization/delete", { organizationId: at.org });
    expect(await until(() => terminals.every((terminal) => terminal.closed !== null))).toBe(true);
    expect(terminals.map((terminal) => terminal.closed)).toEqual([ENDED, ENDED]);
  });

  it("[TC-PDAUTO-222] ends at the next check after they sign out, are banned, or revoke the key it was opened with", async () => {
    const at = await place(owner, true);
    const [out, banned, stays] = [await newcomer(), await newcomer(), await newcomer()];
    for (const { id, who } of [out, banned, stays]) { await join(at.org, id); await open(who, at.org); }
    const key = await ok(stays.who, "POST", "/account/api-keys", { name: "terminal", tier: "write", scopes: [] });
    const [signedOut, ban, byKey, kept] = [
      await working(out.who, at), await working(banned.who, at),
      await working({ "x-api-key": String(key.key) }, at), await working(stays.who, at),
    ];
    await swept();
    expect([signedOut, ban, byKey, kept].map((terminal) => terminal.closed)).toEqual([null, null, null, null]);
    await ok(out.who, "POST", "/api/auth/sign-out", {});
    await ok(owner, "POST", "/api/auth/admin/ban-user", { userId: banned.id });
    await ok(stays.who, "DELETE", `/account/api-keys/${String(key.id)}`);
    await swept();
    expect([signedOut, ban, byKey, kept].map((terminal) => terminal.closed)).toEqual([ENDED, ENDED, ENDED, null]);
  });
});

describe("the page a terminal is opened from", () => {
  it("[TC-PDAUTO-225][TC-PDAUTO-226][TC-PDAUTO-227] is pdmux's own for a browser with a login, and is not asked of anything else", async () => {
    const at = await place(owner, true);
    const key = { "x-api-key": String((await ok(owner, "POST", "/account/api-keys", { name: "script", tier: "write", scopes: [] })).key) };
    const cases: Array<[string, Who, boolean]> = [
      ["another site", { ...owner, origin: "https://other.test" }, false],
      ["an address of the list", { ...owner, origin: LIVE_PAGE }, true],
      ["the address the request went to", { ...owner, origin: `http://127.0.0.1:${api.port}` }, true],
      ["the desktop app's relay", owner, true],
      ["an API key", key, true],
    ];
    for (const [what, who, opens] of cases) {
      const terminal = await api.openTerminal(who, at.host);
      expect([what, terminal.opened]).toEqual([what, opens]);
      if (opens) { expect([what, await types(terminal, at, "typed")]).toEqual([what, true]); terminal.close(); }
    }
  });
});
