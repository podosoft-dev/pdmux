import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { LIVE_PAGE, startLiveApi, until, type LiveApi, type Who } from "../testing/live-api";
import { liveOrganizations, type LiveOrganizations } from "../testing/live-organizations";

/** What somebody taken out of an organization still reads of it, with a session that still names it. */

setDefaultTimeout(20_000);
let api: LiveApi;
let live: LiveOrganizations;

beforeAll(async () => {
  api = await startLiveApi();
  live = await liveOrganizations(api);
}, 30_000);
afterAll(async () => { await api?.stop(); });

/** The fleet's event stream as `who` gets it, as text. */
async function watch(who: Who): Promise<{ text(): string; close(): void }> {
  const stop = new AbortController();
  const response = await fetch(`http://127.0.0.1:${api.port}/fleet/events`, { headers: { origin: LIVE_PAGE, ...who }, signal: stop.signal });
  expect(response.status).toBe(200);
  if (!response.body) throw new Error("no event stream");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        text += decoder.decode(value, { stream: true });
      }
    } catch { /* closed by the test */ }
  })();
  expect(await until(() => text.includes("ready"))).toBe(true);
  return { text: () => text, close: () => stop.abort() };
}

describe("somebody taken out of an organization", () => {
  it("[TC-PDADMIN-059] does not see its hosts over REST", async () => {
    const at = await live.place(live.owner, true);
    const person = await live.member(at.org);
    expect((await api.ask(person.who, "GET", `/hosts/${at.host}`)).status).toBe(200);
    await live.remove(at.org, person.email);
    live.staleSession(person.id, at.org);
    expect(JSON.stringify((await api.ask(person.who, "GET", "/hosts")).body)).not.toContain(at.host);
    expect((await api.ask(person.who, "GET", `/hosts/${at.host}`)).status).toBe(404);
    expect((await api.ask(person.who, "GET", `/hosts/${at.host}/metrics`)).status).toBe(404);
  });

  it("[TC-PDADMIN-060] hears none of its events, while the members who stay do", async () => {
    const at = await live.place(live.owner, true);
    const [leaves, stays] = [await live.member(at.org), await live.member(at.org)];
    const [gone, kept] = [await watch(leaves.who), await watch(stays.who)];
    try {
      await live.remove(at.org, leaves.email);
      live.staleSession(leaves.id, at.org);
      const [goneFrom, keptFrom] = [gone.text().length, kept.text().length];
      await live.ok(live.owner, "PATCH", `/hosts/${at.host}`, { label: "renamed" });
      expect(await until(() => kept.text().slice(keptFrom).includes("hosts.changed"), 5_000)).toBe(true);
      await Bun.sleep(500);
      expect(gone.text().slice(goneFrom)).not.toContain("hosts.changed");
    } finally {
      gone.close();
      kept.close();
    }
  });
});
