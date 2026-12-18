import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Host } from "../hosts/host.entity";
import { actor, refusal, shareWorld, who } from "./share-world";

/** A share of one native session ends with the session (closed, or its PTY exited). */
const S1 = "00000000-0000-4000-8000-00000000a001";
const NEVER = "00000000-0000-4000-8000-00000000a0ff";
let world: Awaited<ReturnType<typeof shareWorld>>;
let host = "";

const listing = (sessions: { sessionId: string; name: string }[]) => ({ lastHeartbeat: { sessions: sessions.map((one) => ({ ...one, backend: "native", attached: 0, windows: 1 })) } as never });

beforeEach(async () => {
  world = await shareWorld();
  host = await world.host("personal:owner", "owner-box");
  await world.db.getRepository(Host).update({ id: host }, listing([{ sessionId: S1, name: "work" }]));
  await world.shares.create(who("owner"), actor("owner"), { resourceType: "session", hostId: host, sessionKey: S1, teamId: "t1", level: "view" });
});
afterEach(async () => world.close());

describe("a shared native session that ends", () => {
  it("[TC-PDTEAM-081] its share ends: the member's session list drops it and attaching by its sessionId is 404", async () => {
    expect((await world.shares.sharedSessions(who("member"))).map((one) => one.sessionKey)).toEqual([S1]);
    expect((await world.access.session(who("member"), host, S1, "view")).via).toBe("team");
    // The session is closed: the host's next report no longer lists it.
    await world.db.getRepository(Host).update({ id: host }, listing([]));
    expect(await world.shares.sharedSessions(who("member"))).toEqual([]);
    const ended = await refusal(world.access.session(who("member"), host, S1, "view"));
    expect(ended.status).toBe(404);
    // The same answer as a session that never existed: it must not say that the session was there.
    expect(ended).toEqual(await refusal(world.access.session(who("member"), host, NEVER, "view")));
  });
});
