import { beforeEach, describe, expect, it } from "bun:test";
import { AgentRegistryService, HELLO_WAIT_MS, type AgentSocket } from "./agent-registry.service";

class RecordingSocket implements AgentSocket {
  readonly sent: string[] = [];
  closed: { code?: number; reason?: string } | null = null;

  send(data: string): void {
    if (this.closed) throw new Error("socket closed");
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closed = { code, reason };
  }
}

describe("AgentRegistryService", () => {
  let registry: AgentRegistryService;

  beforeEach(() => {
    registry = new AgentRegistryService();
  });

  it("[TC-PDAGENT-057] keeps one socket per host and closes the one it replaces", () => {
    const first = new RecordingSocket();
    const second = new RecordingSocket();

    registry.register("host-1", first, "token-1");
    expect(registry.isConnected("host-1")).toBe(true);

    registry.register("host-1", second, "token-1");
    expect(first.closed?.code).toBe(4000);
    expect(registry.connectedHostIds()).toEqual(["host-1"]);

    // A late close from the replaced socket must not evict the live one.
    registry.unregister("host-1", first);
    expect(registry.isConnected("host-1")).toBe(true);

    registry.unregister("host-1", second);
    expect(registry.isConnected("host-1")).toBe(false);
  });

  it("[TC-PDAGENT-057] reports delivery instead of queueing for an absent agent", () => {
    const socket = new RecordingSocket();
    registry.register("host-1", socket, "token-1");

    expect(registry.sendToHost("host-1", { type: "collect", what: "repos" })).toBe(true);
    expect(JSON.parse(socket.sent[0] ?? "{}")).toEqual({ type: "collect", what: "repos" });

    expect(registry.sendToHost("host-2", { type: "collect", what: "heartbeat" })).toBe(false);

    // A socket that throws on send is reported as undelivered, not as an exception.
    socket.close();
    expect(registry.sendToHost("host-1", { type: "ping", ts: 1 })).toBe(false);
  });

  it("[TC-PDAGENT-057] fans terminal frames out and survives a broken subscriber", () => {
    const seen: string[] = [];
    registry.onTerminalFrame(() => {
      throw new Error("subscriber exploded");
    });
    const unsubscribe = registry.onTerminalFrame((hostId, frame) => seen.push(`${hostId}:${frame.type}`));

    registry.emitTerminalFrame("host-1", { type: "output", termId: "t1", data: "x", dropped: 0 });
    expect(seen).toEqual(["host-1:output"]);

    unsubscribe();
    registry.emitTerminalFrame("host-1", { type: "exit", termId: "t1", code: 0 });
    expect(seen).toEqual(["host-1:output"]);
  });

  it("[TC-PDAUTO-621] knows what an agent can do once its hello was handled and its welcome went out, and gives up on the hello in time", async () => {
    const first = new RecordingSocket();
    expect(registry.isReady("host-1")).toBe(false);
    registry.register("host-1", first, "token-1");
    const since = registry.connectedSince("host-1")!;
    expect([registry.isConnected("host-1"), registry.isReady("host-1", since)]).toEqual([true, false]);
    // A hello this server cannot read never gets handled: such an agent is then as old as it looks.
    expect([registry.isReady("host-1", since + HELLO_WAIT_MS - 1), registry.isReady("host-1", since + HELLO_WAIT_MS)]).toEqual([false, true]);

    // The host's row of the first connection is written after the second one came: it says nothing of that one.
    let written = (): void => undefined;
    const late = registry.storeHello("host-1", () => new Promise((resolve) => { written = resolve; }));
    const second = new RecordingSocket();
    registry.register("host-1", second, "token-1");
    registry.noteWelcomed("host-1", second);
    written();
    await late;
    expect(registry.isReady("host-1")).toBe(false);

    // Nobody sends a hello again that the database refused, so the host does not stay away for it.
    await expect(registry.storeHello("host-1", async () => { throw new Error("the database is away"); })).rejects.toThrow("the database is away");
    expect(registry.isReady("host-1")).toBe(true);
    registry.unregister("host-1", second);
    expect(registry.isReady("host-1")).toBe(false);
  });
});
