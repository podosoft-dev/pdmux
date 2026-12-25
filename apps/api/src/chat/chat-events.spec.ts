import { afterEach, describe, expect, it } from "bun:test";
import "reflect-metadata";

import type { AuthSession } from "../auth/auth.service";
import { HOST_A, ORG } from "../claims/testing/claims-harness";
import { Shutdown } from "../core/shutdown";
import { ResourceShare } from "../fleet/resource-share.entity";
import { Host } from "../hosts/host.entity";
import { type ChatReach, fleetEventResponse, type FleetTeamReach } from "../pdmux/fleet-events";
import { chatReach } from "./chat-reach";
import { agentSession, chatRig, person, type Rig } from "./testing/chat-harness";

/** The notices that a person's seen time or the chats moved: who hears them, and that they say nothing else. */

const rigs: Rig[] = [];
afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.close();
});

const SHARED = "00000000-0000-4000-8000-0000000000a1";

async function stream(options: { user?: string; org?: string; personal?: string | null; shared?: string[]; chats?: ChatReach } = {}) {
  const listeners = new Set<(event: unknown) => void>();
  const abort = new AbortController();
  const team: FleetTeamReach = {
    hosts: async () => options.shared ?? [],
    holds: async (_session, host) => (options.shared ?? []).includes(host),
    personal: async () => options.personal ?? null,
  };
  const response = await fleetEventResponse(new Request("http://localhost/fleet/events", { signal: abort.signal }), {
    shutdown: new Shutdown(),
    auth: {
      guard: async (): Promise<void> => {},
      requireSession: async (): Promise<AuthSession> => person(options.user ?? "pat", options.org ?? ORG),
    },
    hosts: { listIds: async () => [] },
    events: {
      subscribe: async (listener: (event: unknown) => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      onInterruption: () => () => undefined,
    },
    team,
    chats: options.chats ?? { hosts: async () => options.shared ?? [], reads: async (_session, _scope, host) => (options.shared ?? []).includes(host) },
  });
  const reader = response.body!.getReader();
  const got: string[] = [];
  void (async () => {
    const decode = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      got.push(...decode.decode(value).split("\n\n").filter(Boolean).map((line) => line.slice("data: ".length)));
    }
  })().catch(() => undefined);
  // The shared hosts are read once the stream has started.
  await Bun.sleep(50);
  return {
    publish: (event: unknown) => { for (const listener of listeners) listener(event); },
    /** What arrived after a few flushes, without the stream's own lines. */
    async heard(): Promise<string[]> {
      await Bun.sleep(600);
      return got.splice(0).filter((line) => !line.includes('"ready"') && !line.includes('"heartbeat"'));
    },
    close: () => abort.abort(),
  };
}

describe("[TC-PDCOORD-288] chat.seen reaches only the same person", () => {
  it("[TC-PDCOORD-288] tells a person's own streams the name alone, and nobody else", async () => {
    const mine = await stream();
    const theirs = await stream({ user: "sam" });
    mine.publish({ type: "chat.seen", userId: "pat", sessionKey: "$3", text: "secret" });
    theirs.publish({ type: "chat.seen", userId: "pat", sessionKey: "$3", text: "secret" });
    expect(await mine.heard()).toEqual(['{"type":"chat.seen"}']);
    expect(await theirs.heard()).toEqual([]);
    mine.close();
    theirs.close();
  });

  it("[TC-PDCOORD-288] is sent when a seen time really moves", async () => {
    const r = await chatRig();
    rigs.push(r);
    const key = { hostId: HOST_A, backend: "tmux" as const, sessionKey: "$3" };
    await r.note();
    await r.service.see(person(), [], key, new Date(r.h.clock.now));
    await r.service.see(person(), [], key, new Date(r.h.clock.now));
    expect(r.seen).toEqual(["pat"]);
  });
});

describe("[TC-PDCOORD-289] conversations.changed", () => {
  const changed = (scopeId: string, hostId: string) => ({ type: "conversations.changed", scopeId, hostId, text: "secret" });

  it("[TC-PDCOORD-289] reaches the active and the personal scope and a shared host, with the name alone", async () => {
    const own = await stream({ personal: "personal:pat" });
    own.publish(changed(ORG, HOST_A));
    expect(await own.heard()).toEqual(['{"type":"conversations.changed"}']);
    own.publish(changed("personal:pat", HOST_A));
    expect(await own.heard()).toEqual(['{"type":"conversations.changed"}']);
    own.publish(changed("org-b", HOST_A));
    expect(await own.heard()).toEqual([]);
    const shared = await stream({ shared: [SHARED] });
    shared.publish(changed("personal:owner", SHARED));
    expect(await shared.heard()).toContain('{"type":"conversations.changed"}');
    shared.publish(changed("personal:owner", HOST_A));
    expect(await shared.heard()).toEqual([]);
    own.close();
    shared.close();
  });

  it("[TC-PDCOORD-289] tells the end of the last chat a person read on a shared host once, and nothing of one they never read", async () => {
    const VIEWED = "00000000-0000-4000-8000-0000000000a2";
    const r = await chatRig();
    rigs.push(r);
    r.sharing.on = true;
    for (const [hostId, level] of [[SHARED, "operate"], [VIEWED, "view"]] as const) {
      await r.h.db.getRepository(Host).insert({ id: hostId, organizationId: "personal:owner", label: level });
      await r.h.db.getRepository(ResourceShare).insert({
        resourceType: "host", hostId, sessionKey: null, homeScope: "personal:owner", teamId: "t1", grantedBy: "owner", ownerTeamMemberId: "m1", level,
      });
      await r.h.report(hostId, [agentSession("$1", 10)]);
      await r.chat({ host: hostId, org: "personal:owner", key: "$1", created: 10 });
    }
    const chats = chatReach(r.chats, async () => [{ hostId: SHARED }, { hostId: VIEWED }]);
    const [shared, viewed] = [changed("personal:owner", SHARED), changed("personal:owner", VIEWED)];
    const told = ['{"type":"conversations.changed"}'];
    const theirs = await stream({ chats });
    // Told for another reason in the same flush: what they read of the shared host is remembered all the same.
    for (const event of [changed(ORG, HOST_A), shared, viewed]) theirs.publish(event);
    expect(await theirs.heard()).toEqual(told);
    for (const hostId of [SHARED, VIEWED]) await r.h.report(hostId, []);
    theirs.publish(viewed);
    expect(await theirs.heard()).toEqual([]);
    theirs.publish(shared);
    expect(await theirs.heard()).toEqual(told);
    theirs.publish(shared);
    expect(await theirs.heard()).toEqual([]);
    theirs.close();
    // What one stream found is not known to the next.
    const next = await stream({ chats });
    next.publish(shared);
    expect(await next.heard()).toEqual([]);
    next.close();
  });

  it("[TC-PDCOORD-289] forgets nothing when the check fails, and tells nobody new", async () => {
    const answers: (boolean | "fails")[] = ["fails", true, "fails", false, false];
    const own = await stream({ chats: { hosts: async () => [SHARED], reads: async () => {
      const answer = answers.shift()!;
      if (answer === "fails") throw new Error("the database is away");
      return answer;
    } } });
    const heard: number[] = [];
    while (answers.length > 0) {
      own.publish(changed("personal:owner", SHARED));
      heard.push((await own.heard()).length);
    }
    expect(heard).toEqual([0, 1, 1, 1, 0]);
    own.close();
  });

  it("[TC-PDCOORD-289] says it once when more changes than it remembers arrive", async () => {
    const own = await stream();
    for (let index = 0; index < 400; index += 1) own.publish(changed("org-b", `host-${index}`));
    expect(await own.heard()).toEqual(['{"type":"conversations.changed"}']);
    own.close();
  });

  it("[TC-PDCOORD-289] is published on connect, a message, a disconnect, retention, and the ask appearing, changing and going", async () => {
    const r = await chatRig();
    rigs.push(r);
    const who = person();
    const mine = `${ORG} ${HOST_A}`;
    const report = async (ask?: { id: string; kind: string }) => {
      const session = agentSession("$3", 100, "billing", ask);
      await r.h.report(HOST_A, [session]);
      await r.chats.noteHeartbeat(HOST_A, [session]);
    };
    await report();
    const { id } = await r.chats.connect(who, { hostId: HOST_A, backend: "tmux", sessionKey: "$3", provider: "claude" });
    expect(r.changed.splice(0)).toEqual([mine]);
    await report();
    expect(r.changed.splice(0)).toEqual([]);
    const caller = { hostId: HOST_A, backend: "tmux" as const, sessionKey: "$3", provider: "claude" as const, hostLabel: "host", organizationId: ORG };
    const event = { createdAt: 100, provider: "claude" as const, conversationId: "cli-1", role: "assistant" as const, eventId: "e1" };
    await r.chats.probe(caller, event);
    expect(await r.chats.append(caller, { ...event, id, text: "hello" })).toBe(true);
    expect(r.changed.splice(0)).toEqual([mine]);
    await report({ id: "q1", kind: "question" });
    await report({ id: "q1", kind: "question" });
    expect(r.changed.splice(0)).toEqual([mine]);
    await report({ id: "q2", kind: "question" });
    expect(r.changed.splice(0)).toEqual([mine]);
    await report();
    expect(r.changed.splice(0)).toEqual([mine]);
    await r.chats.disconnect(who, id);
    await r.chats.disconnect(who, id);
    expect(r.changed.splice(0)).toEqual([mine]);
    r.h.clock.now += 40 * 86_400_000;
    await r.chats.sweep();
    expect(r.changed.splice(0)).toEqual([mine]);
    await r.chats.sweep();
    expect(r.changed.splice(0)).toEqual([]);
  });

  it("[TC-PDCOORD-289] is published when a host leaves or a session is replaced", async () => {
    const r = await chatRig();
    rigs.push(r);
    await r.h.report(HOST_A, [agentSession("$3", 100)]);
    await r.chat({ created: 100 });
    await r.chats.noteHeartbeat(HOST_A, [agentSession("$3", 200)]);
    expect(r.changed.splice(0)).toEqual([`${ORG} ${HOST_A}`]);
    await r.chat({ key: "$4", created: 1 });
    await r.chats.hostLeft(HOST_A, ORG);
    expect(r.changed.splice(0)).toEqual([`${ORG} ${HOST_A}`]);
  });
});
