import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { startLiveApi, until, type LiveApi } from "../testing/live-api";
import { liveOrganizations, type LiveOrganizations } from "../testing/live-organizations";
import { ACCESS_ENDED_CLOSE, ACCESS_ENDED_REASON } from "./terminal-access";

/** The terminals of somebody taken out of an organization, on the running API with real logins. */

const ENDED = { code: ACCESS_ENDED_CLOSE, reason: ACCESS_ENDED_REASON };
setDefaultTimeout(20_000);
let api: LiveApi;
let live: LiveOrganizations;

beforeAll(async () => {
  api = await startLiveApi();
  live = await liveOrganizations(api);
}, 30_000);
afterAll(async () => { await api?.stop(); });

describe("a terminal of somebody taken out of the organization", () => {
  it("[TC-PDTERM-241] ends inside five seconds, and is not opened again even by a session that still names the organization", async () => {
    const at = await live.place(live.owner, true);
    const person = await live.member(at.org);
    const terminal = await live.working(person.who, at);
    const removedAt = Date.now();
    await live.remove(at.org, person.email);
    expect(await until(() => terminal.closed !== null, 5_000)).toBe(true);
    expect(Date.now() - removedAt).toBeLessThan(5_000);
    expect(terminal.closed).toEqual(ENDED);
    expect((await api.openTerminal(person.who, at.host)).opened).toBe(false);
    const own = await live.place(person.who, false);
    live.staleSession(person.id, at.org);
    expect((await api.openTerminal(person.who, at.host)).opened).toBe(false);
    // The session is read as their own scope, not refused: their own host still opens.
    expect((await api.openTerminal(person.who, own.host)).opened).toBe(true);
  });

  it("[TC-PDTERM-243] a change of role, or somebody else leaving, ends nobody's terminal", async () => {
    const at = await live.place(live.owner, true);
    const [promoted, stays, leaves] = [await live.member(at.org), await live.member(at.org), await live.member(at.org)];
    const kept = [await live.working(promoted.who, at), await live.working(stays.who, at), await live.working(live.owner, at)];
    await live.setRole(at.org, promoted.id, "admin");
    await live.remove(at.org, leaves.email);
    api.sweep();
    await Bun.sleep(400);
    expect(kept.map((terminal) => terminal.closed)).toEqual([null, null, null]);
    for (const terminal of kept) expect(await live.types(terminal, at, "still")).toBe(true);
  });
});
