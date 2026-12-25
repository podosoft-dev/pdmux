import { describe, expect, it } from "bun:test";
import { fleetEventResponse, type FleetEventDependencies } from "./fleet-events";
import type { AuthSession } from "../auth/auth.service";
import { Shutdown } from "../core/shutdown";

function fixture(shutdown = new Shutdown()): {
  dependencies: FleetEventDependencies;
  publish: (data: unknown) => void;
  interrupt: () => void;
  revoke: () => void;
  requests: Request[];
  subscribers: () => number;
  interruptionListeners: () => number;
} {
  const listeners = new Set<(data: unknown) => void>();
  const interruptions = new Set<() => void>();
  const requests: Request[] = [];
  let valid = true;
  return {
    requests, revoke: (): void => { valid = false; },
    subscribers: (): number => listeners.size,
    interruptionListeners: (): number => interruptions.size,
    publish: (data: unknown): void => { for (const listener of listeners) listener(data); },
    interrupt: (): void => { for (const listener of interruptions) listener(); },
    dependencies: {
      shutdown,
      auth: { guard: async (): Promise<void> => {}, requireSession: async (request: Request): Promise<AuthSession> => {
        requests.push(request);
        if (!valid) throw new Error("Session revoked");
        return { user: { id: "owner" }, session: {} };
      } },
      hosts: { listIds: async (scope: string): Promise<string[]> => scope === "personal:owner" ? ["owned"] : [] },
      events: {
        subscribe: async (listener: (data: unknown) => void): Promise<() => void> => {
          listeners.add(listener);
          return (): void => { listeners.delete(listener); };
        },
        onInterruption: (listener: () => void): (() => void) => {
          interruptions.add(listener);
          return (): void => { interruptions.delete(listener); };
        },
      },
    },
  };
}

describe("[TC-PDWEB-033] scoped fleet event stream", () => {
  it("filters foreign hosts, coalesces bursts, and never sends host payloads", async (): Promise<void> => {
    const state = fixture();
    const abort = new AbortController();
    const response = await fleetEventResponse(new Request("http://localhost/fleet/events", { signal: abort.signal }), state.dependencies);
    const reader = response.body!.getReader();
    const decode = new TextDecoder();
    try {
      expect(decode.decode((await reader.read()).value)).toContain('"ready"');
      state.publish({ type: "host.heartbeat", hostId: "foreign", token: "must-not-leak" });
      const next = reader.read();
      expect(await Promise.race([next.then(() => "leak"), Bun.sleep(350).then(() => "quiet")])).toBe("quiet");
      for (let index = 0; index < 500; index += 1) state.publish({ type: "host.heartbeat", hostId: "owned", resource: "private payload" });
      expect(decode.decode((await next).value)).toBe('data: {"type":"hosts.changed"}\n\n');
      const extra = reader.read();
      expect(await Promise.race([extra.then(() => "duplicate"), Bun.sleep(350).then(() => "quiet")])).toBe("quiet");
      abort.abort();
      expect((await extra).done).toBe(true);
      expect(state.subscribers()).toBe(0);
    } finally { abort.abort(); await reader.cancel(); }
  });

  it("revalidates using a fresh Request and closes after revocation", async (): Promise<void> => {
    const state = fixture();
    const request = new Request("http://localhost/fleet/events", { headers: { cookie: "session=fixture" } });
    const response = await fleetEventResponse(request, state.dependencies);
    const reader = response.body!.getReader();
    try {
      await reader.read();
      state.revoke();
      state.publish({ type: "host.update", hostId: "owned" });
      expect((await reader.read()).done).toBe(true);
      expect(state.requests[1]).not.toBe(request);
      expect(state.requests[1]?.headers.get("cookie")).toBe("session=fixture");
      expect(state.subscribers()).toBe(0);
    } finally { await reader.cancel(); }
  });

  it("rejects an unauthenticated connection before subscribing", async (): Promise<void> => {
    const state = fixture();
    state.revoke();
    await expect(fleetEventResponse(new Request("http://localhost/fleet/events"), state.dependencies)).rejects.toThrow("Session revoked");
    expect(state.subscribers()).toBe(0);
  });
});

describe("[TC-PDWEB-037] fleet stream after an event bus interruption", () => {
  it("tells the client to reload once, then sends invalidations as before", async (): Promise<void> => {
    const state = fixture();
    const abort = new AbortController();
    const response = await fleetEventResponse(new Request("http://localhost/fleet/events", { signal: abort.signal }), state.dependencies);
    const reader = response.body!.getReader();
    const decode = new TextDecoder();
    try {
      expect(decode.decode((await reader.read()).value)).toContain('"ready"');
      expect(state.interruptionListeners()).toBe(1);
      // Notices lost in the outage are covered by the resync, whatever hosts they named.
      state.publish({ type: "host.heartbeat", hostId: "owned" });
      state.interrupt();
      state.interrupt();
      expect(decode.decode((await reader.read()).value)).toBe('data: {"type":"resync"}\n\n');
      const extra = reader.read();
      expect(await Promise.race([extra.then(() => "duplicate"), Bun.sleep(350).then(() => "quiet")])).toBe("quiet");
      state.publish({ type: "host.update", hostId: "owned" });
      expect(decode.decode((await extra).value)).toBe('data: {"type":"hosts.changed"}\n\n');
      abort.abort();
      expect((await reader.read()).done).toBe(true);
      expect(state.interruptionListeners()).toBe(0);
    } finally { abort.abort(); await reader.cancel(); }
  });

  it("closes instead of resyncing a session that was revoked", async (): Promise<void> => {
    const state = fixture();
    const response = await fleetEventResponse(new Request("http://localhost/fleet/events"), state.dependencies);
    const reader = response.body!.getReader();
    try {
      await reader.read();
      state.revoke();
      state.interrupt();
      expect((await reader.read()).done).toBe(true);
      expect(state.interruptionListeners()).toBe(0);
    } finally { await reader.cancel(); }
  });
});

describe("[TC-PDAGENT-130] the fleet stream ends when the API stops", () => {
  it("closes the stream and unsubscribes as soon as shutdown starts", async (): Promise<void> => {
    const shutdown = new Shutdown();
    const state = fixture(shutdown);
    const response = await fleetEventResponse(new Request("http://localhost/fleet/events"), state.dependencies);
    const reader = response.body!.getReader();
    try {
      await reader.read();
      shutdown.begin();
      // The browser's EventSource reconnects to the next instance.
      expect((await reader.read()).done).toBe(true);
      expect(state.subscribers()).toBe(0);
      expect(state.interruptionListeners()).toBe(0);
    } finally { await reader.cancel(); }
  });

  it("leaves no shutdown listener behind when the client goes first", async (): Promise<void> => {
    let active = 0;
    const shutdown = {
      onShutdown: (): (() => void) => {
        active += 1;
        return (): void => { active -= 1; };
      },
    };
    const state = fixture();
    const abort = new AbortController();
    const response = await fleetEventResponse(
      new Request("http://localhost/fleet/events", { signal: abort.signal }),
      { ...state.dependencies, shutdown },
    );
    const reader = response.body!.getReader();
    try {
      await reader.read();
      expect(active).toBe(1);
      abort.abort();
      expect((await reader.read()).done).toBe(true);
      expect(active).toBe(0);
    } finally { await reader.cancel(); }
  });
});

describe("[TC-PDWEB-059] host list changes reach the scope that saw them", () => {
  it("tells the scope about a host it no longer lists, and no other scope", async (): Promise<void> => {
    // A deleted host is gone from `listIds` by the time the notice arrives, so matching
    // by id alone dropped the one notice that should remove it from other browsers.
    const state = fixture();
    const abort = new AbortController();
    const response = await fleetEventResponse(new Request("http://localhost/fleet/events", { signal: abort.signal }), state.dependencies);
    const reader = response.body!.getReader();
    const decode = new TextDecoder();
    try {
      await reader.read();
      state.publish({ type: "host.removed", hostId: "deleted", scopeId: "personal:someone-else" });
      const next = reader.read();
      expect(await Promise.race([next.then(() => "leak"), Bun.sleep(350).then(() => "quiet")])).toBe("quiet");
      state.publish({ type: "host.removed", hostId: "deleted", scopeId: "personal:owner" });
      expect(decode.decode((await next).value)).toBe('data: {"type":"hosts.changed"}\n\n');
    } finally { abort.abort(); await reader.cancel(); }
  });

  it("says hosts.changed when a burst overflows what one flush remembers", async (): Promise<void> => {
    // Past the limit a notice is not remembered, so it cannot be checked against the
    // scope; the owned host arriving last must still reach this browser.
    const state = fixture();
    const abort = new AbortController();
    const response = await fleetEventResponse(new Request("http://localhost/fleet/events", { signal: abort.signal }), state.dependencies);
    const reader = response.body!.getReader();
    const decode = new TextDecoder();
    try {
      await reader.read();
      for (let index = 0; index < 300; index += 1) state.publish({ type: "host.heartbeat", hostId: `foreign-${index}` });
      state.publish({ type: "host.heartbeat", hostId: "owned" });
      expect(decode.decode((await reader.read()).value)).toBe('data: {"type":"hosts.changed"}\n\n');
    } finally { abort.abort(); await reader.cancel(); }
  });
});

describe("workflow changes reach their organization only", () => {
  it("sends workflows.changed to the scope that owns the workflow, and nothing of the run", async (): Promise<void> => {
    const state = fixture();
    const abort = new AbortController();
    const response = await fleetEventResponse(new Request("http://localhost/fleet/events", { signal: abort.signal }), state.dependencies);
    const reader = response.body!.getReader();
    const decode = new TextDecoder();
    try {
      await reader.read();
      state.publish({ type: "workflows.changed", scopeId: "personal:someone-else" });
      const next = reader.read();
      expect(await Promise.race([next.then(() => "leak"), Bun.sleep(350).then(() => "quiet")])).toBe("quiet");
      state.publish({ type: "workflows.changed", scopeId: "personal:owner", runId: "must-not-leak" });
      expect(decode.decode((await next).value)).toBe('data: {"type":"workflows.changed"}\n\n');
    } finally { abort.abort(); await reader.cancel(); }
  });
});

describe("[TC-PDNOTIFY-018] a new personal notice reaches its organization only", () => {
  it("sends notifications.changed to the scope whose feed grew, and nothing of the item", async (): Promise<void> => {
    const state = fixture();
    const abort = new AbortController();
    const response = await fleetEventResponse(new Request("http://localhost/fleet/events", { signal: abort.signal }), state.dependencies);
    const reader = response.body!.getReader();
    const decode = new TextDecoder();
    try {
      await reader.read();
      state.publish({ type: "notifications.changed", scopeId: "personal:someone-else" });
      const next = reader.read();
      expect(await Promise.race([next.then(() => "leak"), Bun.sleep(350).then(() => "quiet")])).toBe("quiet");
      state.publish({ type: "notifications.changed", scopeId: "personal:owner", title: "must-not-leak" });
      expect(decode.decode((await next).value)).toBe('data: {"type":"notifications.changed"}\n\n');
    } finally { abort.abort(); await reader.cancel(); }
  });
});

describe("[TC-PDCOORD-024] claim changes reach their organization only", () => {
  it("[TC-PDCOORD-024] sends claims.changed to the scope whose claims changed, and nothing of the claim", async (): Promise<void> => {
    const state = fixture();
    const abort = new AbortController();
    const response = await fleetEventResponse(new Request("http://localhost/fleet/events", { signal: abort.signal }), state.dependencies);
    const reader = response.body!.getReader();
    const decode = new TextDecoder();
    try {
      await reader.read();
      state.publish({ type: "claims.changed", scopeId: "personal:someone-else" });
      const next = reader.read();
      expect(await Promise.race([next.then(() => "leak"), Bun.sleep(350).then(() => "quiet")])).toBe("quiet");
      state.publish({ type: "claims.changed", scopeId: "personal:owner", repo: "must-not-leak" });
      expect(decode.decode((await next).value)).toBe('data: {"type":"claims.changed"}\n\n');
    } finally { abort.abort(); await reader.cancel(); }
  });
});

describe("[TC-PDCOORD-077] note changes reach their organization only", () => {
  it("[TC-PDCOORD-077] sends notes.changed to the scope whose notes changed, and nothing of the note", async (): Promise<void> => {
    const state = fixture();
    const abort = new AbortController();
    const response = await fleetEventResponse(new Request("http://localhost/fleet/events", { signal: abort.signal }), state.dependencies);
    const reader = response.body!.getReader();
    const decode = new TextDecoder();
    try {
      await reader.read();
      state.publish({ type: "notes.changed", scopeId: "personal:someone-else" });
      const next = reader.read();
      expect(await Promise.race([next.then(() => "leak"), Bun.sleep(350).then(() => "quiet")])).toBe("quiet");
      state.publish({ type: "notes.changed", scopeId: "personal:owner", text: "must-not-leak" });
      expect(decode.decode((await next).value)).toBe('data: {"type":"notes.changed"}\n\n');
    } finally { abort.abort(); await reader.cancel(); }
  });
});

describe("[TC-PDWEB-586] a credential's state on a host reaches the host's organization only", () => {
  it("[TC-PDWEB-586] sends credentials.changed once for a burst, for a host of the scope and for no other event of it", async (): Promise<void> => {
    const state = fixture();
    const abort = new AbortController();
    const response = await fleetEventResponse(new Request("http://localhost/fleet/events", { signal: abort.signal }), state.dependencies);
    const reader = response.body!.getReader();
    const decode = new TextDecoder();
    const said = async (): Promise<string> => decode.decode((await reader.read()).value);
    try {
      await reader.read();
      state.publish({ type: "host.credentials-changed", hostId: "foreign" });
      const next = said();
      expect(await Promise.race([next.then(() => "leak"), Bun.sleep(350).then(() => "quiet")])).toBe("quiet");
      for (let index = 0; index < 500; index += 1) state.publish({ type: "host.credentials-changed", hostId: "owned", name: "must-not-leak" });
      expect([await next, await said()]).toEqual(['data: {"type":"hosts.changed"}\n\n', 'data: {"type":"credentials.changed"}\n\n']);
      state.publish({ type: "host.heartbeat", hostId: "owned" });
      expect(await said()).toBe('data: {"type":"hosts.changed"}\n\n');
      expect(await Promise.race([said(), Bun.sleep(350).then(() => "quiet")])).toBe("quiet");
    } finally { abort.abort(); await reader.cancel(); }
  });
});

describe("[TC-PDWEB-124] layout changes reach their own user only", () => {
  it("sends the layout's name, revision and writer to the owner, and nothing to anyone else", async (): Promise<void> => {
    const state = fixture();
    const abort = new AbortController();
    const response = await fleetEventResponse(new Request("http://localhost/fleet/events", { signal: abort.signal }), state.dependencies);
    const reader = response.body!.getReader();
    const decode = new TextDecoder();
    try {
      await reader.read();
      state.publish({ type: "layout.changed", userId: "someone-else", name: "default", revision: 1, writer: null });
      const next = reader.read();
      expect(await Promise.race([next.then(() => "leak"), Bun.sleep(350).then(() => "quiet")])).toBe("quiet");
      // A burst on one layout says it once, with the latest revision.
      state.publish({ type: "layout.changed", userId: "owner", name: "default", revision: 2, writer: "tab-a", payload: { secret: true } });
      state.publish({ type: "layout.changed", userId: "owner", name: "default", revision: 3, writer: "tab-a" });
      expect(decode.decode((await next).value)).toBe('data: {"type":"layout.changed","name":"default","revision":3,"writer":"tab-a"}\n\n');
      state.publish({ type: "layout.changed", userId: "owner", name: "layout-1a2b3c4d", revision: 4, writer: null, deleted: true });
      expect(decode.decode((await reader.read()).value)).toBe('data: {"type":"layout.changed","name":"layout-1a2b3c4d","revision":4,"writer":null,"deleted":true}\n\n');
    } finally { abort.abort(); await reader.cancel(); }
  });
});

describe("[TC-PDCOORD-313] notices that arise together", () => {
  const all = (state: ReturnType<typeof fixture>): void => {
    state.publish({ type: "host.heartbeat", hostId: "owned" });
    state.publish({ type: "notes.changed", scopeId: "personal:owner" });
    state.publish({ type: "conversations.changed", scopeId: "personal:owner", hostId: "owned" });
    state.publish({ type: "chat.seen", userId: "owner" });
  };
  const ALL = ["hosts.changed", "notes.changed", "conversations.changed", "chat.seen"];
  const types = (text: string): string[] => [...text.matchAll(/"type":"([^"]+)"/g)].map((found) => found[1]!).filter((type) => type !== "heartbeat");
  /** What the reader is given until nothing came for `quietMs`. */
  const rest = async (reader: { read(): Promise<{ value?: Uint8Array }> }, quietMs: number): Promise<string[]> => {
    const decode = new TextDecoder();
    let text = "";
    for (;;) {
      const chunk = await Promise.race([reader.read().then(({ value }) => decode.decode(value)), Bun.sleep(quietMs).then(() => null)]);
      if (chunk === null) return types(text);
      text += chunk;
    }
  };

  it("[TC-PDCOORD-313] all go out, although nobody has read the first one yet", async (): Promise<void> => {
    const state = fixture();
    const abort = new AbortController();
    const response = await fleetEventResponse(new Request("http://localhost/fleet/events", { signal: abort.signal }), state.dependencies);
    const reader = response.body!.getReader();
    try {
      await reader.read();
      all(state);
      await Bun.sleep(400);
      expect(await rest(reader, 600)).toEqual(ALL);
    } finally { abort.abort(); await reader.cancel(); }
  });

  it("[TC-PDCOORD-313] wait for a reader that is behind, and then come once each", async (): Promise<void> => {
    const state = fixture();
    const abort = new AbortController();
    const response = await fleetEventResponse(new Request("http://localhost/fleet/events", { signal: abort.signal }), state.dependencies);
    const reader = response.body!.getReader();
    try {
      // `ready` is not taken yet, over two flushes with news in each.
      all(state);
      await Bun.sleep(300);
      all(state);
      await Bun.sleep(300);
      expect(await rest(reader, 600)).toEqual(["ready", ...ALL]);
    } finally { abort.abort(); await reader.cancel(); }
  });

  it("[TC-PDCOORD-313] reach a browser over HTTP within the second", async (): Promise<void> => {
    const state = fixture();
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: (request) => fleetEventResponse(request, state.dependencies) });
    const abort = new AbortController();
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/`, { signal: abort.signal });
      let text = "";
      const read = (async (): Promise<void> => {
        const decode = new TextDecoder();
        for await (const chunk of response.body!) text += decode.decode(chunk, { stream: true });
      })().catch(() => undefined);
      await Bun.sleep(100);
      all(state);
      await Bun.sleep(900);
      expect(types(text)).toEqual(["ready", ...ALL]);
      abort.abort();
      await read;
    } finally { abort.abort(); await server.stop(true); }
  });
});
