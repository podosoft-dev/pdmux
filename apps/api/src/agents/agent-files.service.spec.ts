import { beforeEach, describe, expect, it, mock } from "bun:test";
import { fsTransferResultSchema, type AgentDownstream, type FsDir } from "@pdmux/protocol";

import { AgentFilesService } from "./agent-files.service";
import { AgentRegistryService } from "./agent-registry.service";
import { ReconnectingAgent } from "./reconnecting-agent.fixture";
import { HostsService } from "../hosts/hosts.service";

const HOST = "11111111-2222-3333-4444-555555555555";
const ORG = "org-a";

/** `ask` awaits the scope gate before sending, so the frame lands a tick later. */
const flush = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

function build(options: { capabilities?: string[]; enabled?: boolean; online?: boolean; agentVersion?: string | null } = {}) {
  const sent: AgentDownstream[] = [];
  const registry = {
    isReady: () => true,
    sendToHost: mock((_hostId: string, frame: AgentDownstream) => {
      sent.push(frame);
      return options.online ?? true;
    }),
  } as unknown as AgentRegistryService;
  const hosts = {
    get: mock(async () => ({
      id: HOST,
      enabled: options.enabled ?? true,
      capabilities: options.capabilities ?? ["files"],
      agentVersion: options.agentVersion === undefined ? "0.1.46" : options.agentVersion,
    })),
  } as unknown as HostsService;
  return { service: new AgentFilesService(registry, hosts), sent, hosts };
}

describe("[TC-PDTERM-141] a directory answer belongs to the request that asked for it", () => {
  let ctx: ReturnType<typeof build>;

  beforeEach(() => {
    ctx = build();
  });

  it("asks the host and settles when the matching answer arrives", async () => {
    const pending = ctx.service.list(ORG, HOST, "project");
    await flush();
    const frame = ctx.sent[0] as { type: string; requestId: string; path: string };
    expect(frame.type).toBe("fsList");
    expect(frame.path).toBe("project");
    // ⚠ THE PATH IS PASSED THROUGH UNTOUCHED. The fence is the agent's root
    // handle; a check here would be a second, weaker opinion about a question
    // that is already answered structurally.
    expect(frame.requestId).toMatch(/^[0-9a-f-]{36}$/);

    ctx.service.settle({ requestId: frame.requestId, path: "project", home: "/home/pdmux", entries: [], dropped: 0, truncated: false, error: null });
    await expect(pending).resolves.toMatchObject({ path: "project", error: null });
  });

  it("never lets an answer for one request settle another", async () => {
    /**
     * ⚠ THIS IS THE DIFFERENCE FROM A GIT TREE, AND THE REASON REQUESTS CARRY AN
     * ID. A tree is immutable per sha, so any answer for that sha is the right
     * one. A directory is true for an instant: settling a new request with an
     * older frame because the PATH matched would show somebody the directory as
     * it was before they changed it.
     */
    const first = ctx.service.list(ORG, HOST, "same");
    const second = ctx.service.list(ORG, HOST, "same");
    await flush();
    const [a, b] = ctx.sent as { requestId: string }[];
    expect(a?.requestId).not.toBe(b?.requestId);

    const stale: FsDir = {
      requestId: a!.requestId,
      path: "same",
      home: "/home/pdmux",
      entries: [{ name: "old.txt", dir: false, symlink: false, size: 1, modified: 0, mode: 0 }],
      dropped: 0,
      truncated: false,
      error: null,
    };
    ctx.service.settle(stale);
    await expect(first).resolves.toMatchObject({ entries: [{ name: "old.txt" }] });

    // The second is still waiting — the path matched and that changed nothing.
    ctx.service.settle({ ...stale, requestId: b!.requestId, entries: [{ name: "new.txt", dir: false, symlink: false, size: 1, modified: 0, mode: 0 }] });
    await expect(second).resolves.toMatchObject({ entries: [{ name: "new.txt" }] });
  });

  it("drops an answer nobody is waiting for, without ceremony", () => {
    // What a retry after a timeout looks like. It is not an error.
    expect(() =>
      ctx.service.settle({ requestId: "unknown", path: "", home: "/home/pdmux", entries: [], dropped: 0, truncated: false, error: null }),
    ).not.toThrow();
  });

  it("refuses an agent that cannot browse, instead of waiting out the timeout", async () => {
    // ⚠ READ THE CAPABILITY, DO NOT ASSUME IT. An older agent ignores the frame,
    // and the caller would sit through the deadline for an answer never coming.
    // It also means the host HAS a usable home — an account without one announces
    // nothing, and that is a fact rather than an empty directory.
    ctx = build({ capabilities: ["exec"] });
    await expect(ctx.service.list(ORG, HOST, "")).rejects.toMatchObject({ code: "HOST_FILES_UNSUPPORTED" });
    expect(ctx.sent).toHaveLength(0);
  });

  it("refuses a disconnected host without leaving a promise behind", async () => {
    ctx = build({ online: false });
    await expect(ctx.service.list(ORG, HOST, "")).rejects.toMatchObject({ code: "HOST_OFFLINE" });
    // The next call must still be able to run: a leaked pending entry would eat
    // one of the in-flight slots forever.
    ctx = build();
    const next = ctx.service.list(ORG, HOST, "");
    await flush();
    const frame = ctx.sent[0] as { requestId: string };
    expect(frame).toBeDefined();
    // Settled rather than abandoned: an unresolved request holds its deadline
    // timer, and a suite that leaves those behind does not exit.
    ctx.service.settle({ requestId: frame.requestId, path: "", home: "/home/pdmux", entries: [], dropped: 0, truncated: false, error: null });
    await expect(next).resolves.toMatchObject({ error: null });
  });

  it("caps what one host can be made to do at once", async () => {
    // A tree view is a click multiplier: one directory with fifty children is
    // fifty potential requests, and a retrying browser is more.
    const inFlight = Array.from({ length: 16 }, (_, i) => ctx.service.list(ORG, HOST, `d${i}`));
    await flush();
    await expect(ctx.service.list(ORG, HOST, "one-too-many")).rejects.toMatchObject({ code: "HOST_FILES_BUSY" });
    for (const [index, promise] of inFlight.entries()) {
      const frame = ctx.sent[index] as { requestId: string };
      ctx.service.settle({ requestId: frame.requestId, path: `d${index}`, home: "/home/pdmux", entries: [], dropped: 0, truncated: false, error: null });
      await promise;
    }
  });
});

describe("[TC-PDFILE-004] transfer response ownership", (): void => {
  it("gates old agents and matches responses to the authenticated host", async (): Promise<void> => {
    const input = { transferId: "11111111-1111-4111-8111-111111111111", entryId: "22222222-2222-4222-8222-222222222222", action: "stat" as const, path: "file" };
    const old = build();
    await expect(old.service.transfer(ORG, HOST, input)).rejects.toMatchObject({ code: "HOST_FILES_TRANSFER_UNSUPPORTED" });
    expect(old.sent).toHaveLength(0);
    const ctx = build({ capabilities: ["files", "files-transfer-v1"] });
    let settled = false;
    const pending = ctx.service.transfer(ORG, HOST, input).then((result) => { settled = true; return result; });
    await flush();
    await flush();
    const frame = ctx.sent[0];
    if (frame?.type !== "fsTransfer") throw new Error("Missing transfer frame");
    const answer = fsTransferResultSchema.parse(frame.transfer);
    ctx.service.settle(answer, "another-host");
    await flush();
    expect(settled).toBe(false);
    ctx.service.settle(answer, HOST);
    await expect(pending).resolves.toMatchObject({ transferId: input.transferId, entryId: input.entryId });
  });
});

describe("[TC-PDFILE-037] which printed paths are files, asked of the host", () => {
  type ResolveFrame = { type: string; requestId: string; session: string; paths: string[] };

  it("[TC-PDFILE-037] sends the session and the paths, and answers in the order asked", async () => {
    const ctx = build();
    const pending = ctx.service.resolve(ORG, HOST, "$3", ["src/a.ts", "/etc/passwd", "b.md"]);
    await flush();
    const frame = ctx.sent[0] as ResolveFrame;
    expect(frame).toMatchObject({ type: "fsResolve", session: "$3", paths: ["src/a.ts", "/etc/passwd", "b.md"] });
    // Through the scope gate, like every files request.
    expect((ctx.hosts.get as ReturnType<typeof mock>).mock.calls[0]).toEqual([ORG, HOST]);
    ctx.service.settle({
      requestId: frame.requestId,
      entries: [
        { path: "src/a.ts", file: "work/src/a.ts", temp: null },
        { path: "/etc/passwd", file: null, temp: null },
        { path: "b.md", file: "work/b.md", temp: null },
      ],
    }, HOST);
    expect(await pending).toEqual([
      { path: "src/a.ts", file: "work/src/a.ts", temp: null },
      { path: "/etc/passwd", file: null, temp: null },
      { path: "b.md", file: "work/b.md", temp: null },
    ]);
  });

  it("[TC-PDWEB-157] carries a temp path through, and reads and slices with the temp flag", async () => {
    const ctx = build();
    const pending = ctx.service.resolve(ORG, HOST, "$3", ["/tmp/s/a.md", "b.md"]);
    await flush();
    const frame = ctx.sent[0] as ResolveFrame;
    // An older agent's entries have no `temp` at all: that reads as null, never as undefined.
    ctx.service.settle({ requestId: frame.requestId, entries: [{ path: "/tmp/s/a.md", file: null, temp: "/tmp/s/a.md" }, { path: "b.md", file: "b.md" }] } as never, HOST);
    expect(await pending).toEqual([
      { path: "/tmp/s/a.md", file: null, temp: "/tmp/s/a.md" },
      { path: "b.md", file: "b.md", temp: null },
    ]);

    const read = ctx.service.read(ORG, HOST, "/tmp/s/a.md", true);
    await flush();
    expect(ctx.sent[1]).toMatchObject({ type: "fsRead", path: "/tmp/s/a.md", temp: true });
    const plain = ctx.service.read(ORG, HOST, "a.md");
    await flush();
    expect(ctx.sent[2]).toMatchObject({ type: "fsRead", path: "a.md", temp: false });
    const slice = ctx.service.chunk(ORG, HOST, "/tmp/s/a.md", 0, 10, true);
    await flush();
    expect(ctx.sent[3]).toMatchObject({ type: "fsGet", path: "/tmp/s/a.md", temp: true });
    for (const [i, one] of [read, plain, slice].entries()) {
      ctx.service.settle({ requestId: (ctx.sent[i + 1] as ResolveFrame).requestId, path: "x", lines: [], binary: false, truncated: false, bytes: 0, error: null, data: "", size: 0, offset: 0, eof: true } as never, HOST);
      await one;
    }
  });

  it("[TC-PDFILE-037] reads an entry that does not match what was asked at its place as null", async () => {
    const ctx = build();
    const pending = ctx.service.resolve(ORG, HOST, "$3", ["a.ts", "b.ts", "c.ts"]);
    await flush();
    const frame = ctx.sent[0] as ResolveFrame;
    // Swapped, and one short: neither file may be attached to the other text.
    ctx.service.settle({ requestId: frame.requestId, entries: [{ path: "b.ts", file: "b.ts", temp: null }, { path: "a.ts", file: "a.ts", temp: null }] }, HOST);
    expect(await pending).toEqual([
      { path: "a.ts", file: null, temp: null },
      { path: "b.ts", file: null, temp: null },
      { path: "c.ts", file: null, temp: null },
    ]);
  });

  it("[TC-PDFILE-038] refuses an agent older than the first that answers, and sends it nothing", async () => {
    for (const agentVersion of ["0.1.45", "0.1.45-dev.9+gabc", null, "garbage"]) {
      const ctx = build({ agentVersion });
      await expect(ctx.service.resolve(ORG, HOST, "$3", ["a.ts"])).rejects.toMatchObject({ code: "HOST_FILES_UNSUPPORTED", statusCode: 409 });
      expect(ctx.sent).toHaveLength(0);
    }
    // The capability is still required at any version.
    const old = build({ agentVersion: "0.2.0", capabilities: ["exec"] });
    await expect(old.service.resolve(ORG, HOST, "$3", ["a.ts"])).rejects.toMatchObject({ code: "HOST_FILES_UNSUPPORTED" });
    // A build of the first version, release or not, is asked.
    for (const agentVersion of ["0.1.46", "0.1.46-dev.3+g1a2b3c", "0.2.0"]) {
      const ctx = build({ agentVersion });
      const pending = ctx.service.resolve(ORG, HOST, "$3", ["a.ts"]);
      await flush();
      const frame = ctx.sent[0] as ResolveFrame;
      expect(frame?.type).toBe("fsResolve");
      ctx.service.settle({ requestId: frame.requestId, entries: [] }, HOST);
      await pending;
    }
  });

  it("[TC-PDFILE-039] [TC-PDFILE-068] refuses with HOST_FILES_TIMEOUT, not \"no file\", when the host does not answer in time", async () => {
    const ctx = build();
    const started = Date.now();
    await expect(ctx.service.resolve(ORG, HOST, "$3", ["a.ts", "b.ts"])).rejects.toMatchObject({ code: "HOST_FILES_TIMEOUT", statusCode: 504 });
    // Short, because a pointer is waiting on it.
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("[TC-PDFILE-039] refuses a disabled or disconnected host like the other files requests", async () => {
    await expect(build({ enabled: false }).service.resolve(ORG, HOST, "$3", ["a"])).rejects.toMatchObject({ code: "HOST_DISABLED" });
    await expect(build({ online: false }).service.resolve(ORG, HOST, "$3", ["a"])).rejects.toMatchObject({ code: "HOST_OFFLINE" });
  });

  it("[TC-PDAUTO-621] calls an agent too old only once its hello is in the host's row", async () => {
    const row: { agentVersion: string | null; capabilities: readonly string[] } = { agentVersion: null, capabilities: [] };
    const agent = new ReconnectingAgent(HOST, (agentVersion, capabilities) => { Object.assign(row, { agentVersion, capabilities }); });
    const service = new AgentFilesService(agent.registry, { get: async () => ({ id: HOST, enabled: true, ...row }) } as unknown as HostsService);
    const transfer = { transferId: "11111111-1111-4111-8111-111111111111", entryId: "22222222-2222-4222-8222-222222222222", action: "stat" as const, path: "a" };
    const every = async (): Promise<string[]> => Promise.all([
      service.list(ORG, HOST, ""), service.resolve(ORG, HOST, "$3", ["a.ts"]), service.transfer(ORG, HOST, transfer),
    ].map((asked) => asked.then(() => "answered", (error: { code: string }) => error.code)));
    const away = ["HOST_OFFLINE", "HOST_OFFLINE", "HOST_OFFLINE"];
    expect(await every()).toEqual(away);
    agent.connect();
    await agent.welcome();
    await agent.hello({ version: "0.1.40", capabilities: ["files"] });
    expect(await every()).toEqual(away);
    // One whose version alone is too old, while the agent that replaces it has not said its own.
    await agent.row();
    agent.connect();
    await expect(service.resolve(ORG, HOST, "$3", ["a.ts"])).rejects.toMatchObject({ code: "HOST_OFFLINE" });
    await agent.welcome();
    await agent.hello({ version: "0.1.40", capabilities: [] });
    await agent.row();
    expect(await every()).toEqual(["HOST_FILES_UNSUPPORTED", "HOST_FILES_UNSUPPORTED", "HOST_FILES_TRANSFER_UNSUPPORTED"]);
    agent.close();
  });
});
