import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { startLiveApi, until, type LiveApi } from "../testing/live-api";
import { liveOrganizations, type LiveOrganizations } from "../testing/live-organizations";
import { ACCESS_ENDED_CLOSE, ACCESS_ENDED_REASON } from "./terminal-access";

/** The announcement of a membership change is best effort; here the API never hears one. */

setDefaultTimeout(20_000);
let api: LiveApi;
let live: LiveOrganizations;

beforeAll(async () => {
  api = await startLiveApi({ LIVE_DROP_MEMBERSHIP_CHANGES: "1" });
  live = await liveOrganizations(api);
}, 30_000);
afterAll(async () => { await api?.stop(); });

describe("a membership change nobody announced", () => {
  it("[TC-PDTERM-242] still ends the terminal of somebody taken out of the organization inside five seconds", async () => {
    const at = await live.place(live.owner, true);
    const person = await live.member(at.org);
    const terminal = await live.working(person.who, at);
    const removedAt = Date.now();
    await live.remove(at.org, person.email);
    expect(await until(() => terminal.closed !== null, 5_000)).toBe(true);
    expect(Date.now() - removedAt).toBeLessThan(5_000);
    expect(terminal.closed).toEqual({ code: ACCESS_ENDED_CLOSE, reason: ACCESS_ENDED_REASON });
  });
});
