import { describe, expect, it, mock } from "bun:test";
import { ASK_TEXT_MAX, FS_CHUNK_BYTES, FILE_TRANSFER_CHUNK_BYTES, muxActivitySchema } from "@pdmux/protocol";
import { AppException } from "@podosoft/podokit-contracts";
import { Elysia } from "elysia";
import type { AuthSession } from "../auth/auth.service";
import { databaseUnavailable } from "../auth/database-outage";
import { CLIENT_ADDRESS_HEADER } from "../core/client-address";
import type { AppContext } from "../core/services";
import { ServiceRegistry } from "../core/services";
import { pdmuxHttpPlugin } from "./pdmux.http";
import { resolveScopeId } from "../fleet/session-scope";
import { PDMUX, type PdmuxServices } from "./pdmux.services";
import { PersonalFeed } from "../notifications/personal-feed";
import { viewFor } from "../automation/automation.http";
import type { SessionDispatch } from "../automation/session-dispatch.entity";

const session: AuthSession = {
  user: { id: "user-1", role: "admin", name: "User", email: "user@example.com" },
  session: {},
};

interface TestApplication {
  handle(request: Request): Response | Promise<Response>;
}

function application(overrides: Partial<PdmuxServices>, as: AuthSession = session): TestApplication {
  const pdmux = {
    database: { assertReady: (): void => undefined },
    auth: {
      requireSession: mock(async () => as),
      requireAdmin: mock(async () => as),
      session: mock(async () => as),
    },
    audit: { recordRequest: mock(async () => undefined) },
    // The fake hosts here are all in the caller's own scope: the decision's answer for them.
    access: { host: mock(async (who: AuthSession) => ({ homeScope: resolveScopeId(who), level: "home", via: "own" })) },
    ...overrides,
  } as unknown as PdmuxServices;
  const services = new ServiceRegistry();
  services.register(PDMUX, pdmux);
  return new Elysia()
    .onError(({ error, set }) => {
      if (error instanceof AppException) {
        set.status = error.statusCode;
        return { error: { code: error.code } };
      }
      return undefined;
    })
    .use(pdmuxHttpPlugin({ services } as AppContext));
}

describe("PDMUX HTTP boundary", () => {
  it("[TC-PDNOTIFY-013] reads the personal feed of the caller's scope only, starting from now", async (): Promise<void> => {
    const personalFeed = new PersonalFeed({ epoch: "e1" });
    const text = { en: { title: "t", body: "b" }, ko: { title: "t", body: "b" } };
    personalFeed.add("personal:user-1", { kind: "session.waiting", hostId: "h1", hostName: "a", session: { key: "$1", name: "w" }, url: "/terminals", text });
    personalFeed.add("org-other", { kind: "session.waiting", hostId: "h2", hostName: "b", session: { key: "$2", name: "x" }, url: "/terminals", text });
    const app = application({ personalFeed });
    const fresh = await app.handle(new Request("http://localhost/notifications"));
    expect(await fresh.json()).toEqual({ items: [], cursor: "e1.2" });
    const page = await (await app.handle(new Request("http://localhost/notifications?after=e1.0"))).json() as { items: { hostId: string }[] };
    expect(page.items.map((item) => item.hostId)).toEqual(["h1"]);
  });

  it("[TC-PDNOTIFY-027] gives an approval's notice only to those who may answer it, as the approvals list does", async (): Promise<void> => {
    const personalFeed = new PersonalFeed({ epoch: "e1" });
    const text = { en: { title: "t", body: "b" }, ko: { title: "t", body: "b" } };
    personalFeed.add("org-1", {
      kind: "workflow.approval.requested", hostId: null, hostName: null, session: null, url: "/workflows/runs/r1", text,
      audience: { approvalOwnerId: "owner-1" },
    });
    personalFeed.add("org-1", { kind: "session.waiting", hostId: "h1", hostName: "a", session: { key: "$1", name: "w" }, url: "/terminals", text });
    const member = (id: string, role: string): AuthSession => ({ user: { id, role, name: id, email: `${id}@example.com` }, session: { activeOrganizationId: "org-1" } });
    const kinds = async (as: AuthSession): Promise<string[]> => {
      const page = await (await application({ personalFeed }, as).handle(new Request("http://localhost/notifications?after=e1.0"))).json() as { items: Record<string, unknown>[] };
      // What the check needs stays on the server.
      for (const item of page.items) expect(item).not.toHaveProperty("audience");
      return page.items.map((item) => String(item.kind));
    };
    expect(await kinds(member("someone", "user"))).toEqual(["session.waiting"]);
    expect(await kinds(member("owner-1", "user"))).toEqual(["workflow.approval.requested", "session.waiting"]);
    expect(await kinds(member("admin-1", "admin"))).toEqual(["workflow.approval.requested", "session.waiting"]);
  });

  it("[TC-PDFILE-017] serves exact closed, open and suffix byte ranges including byte zero", async (): Promise<void> => {
    const bytes = Buffer.from("0123456789");
    const chunk = mock(async (_scope: string, _host: string, _path: string, offset: number, length: number) => ({
      data: bytes.subarray(offset, offset + length).toString("base64"), size: bytes.length,
      eof: offset + length >= bytes.length, error: null,
    }));
    const app = application({ agentFiles: { chunk } as unknown as PdmuxServices["agentFiles"] });
    for (const [range, expected, contentRange] of [["bytes=0-2", "012", "bytes 0-2/10"], ["bytes=3-5", "345", "bytes 3-5/10"], ["bytes=8-", "89", "bytes 8-9/10"], ["bytes=-3", "789", "bytes 7-9/10"], ["bytes=7-99", "789", "bytes 7-9/10"]]) {
      const response = await app.handle(new Request("http://localhost/hosts/host-1/files/download?path=clip.mp4&inline=1", { headers: { range: range ?? "" } }));
      expect(response.status).toBe(206);
      expect(response.headers.get("content-range")).toBe(contentRange ?? "");
      expect(response.headers.get("content-length")).toBe(String(expected?.length));
      expect(await response.text()).toBe(expected ?? "");
    }
    const invalid = await app.handle(new Request("http://localhost/hosts/host-1/files/download?path=clip.mp4", { headers: { range: "bytes=99-" } }));
    expect(invalid.status).toBe(416);
    expect(invalid.headers.get("content-range")).toBe("bytes */10");
  });
  it("[TC-PDFILE-017] stops requesting chunks when a streamed preview is cancelled", async (): Promise<void> => {
    const chunk = mock(async (_scope: string, _host: string, _path: string, offset: number) => ({ data: Buffer.from("ab").toString("base64"), size: 10, offset, eof: false, error: null }));
    const response = await application({ agentFiles: { chunk } as unknown as PdmuxServices["agentFiles"] })
      .handle(new Request("http://localhost/hosts/host-1/files/download?path=clip.webm&inline=1"));
    const reader = response.body!.getReader();
    expect((await reader.read()).value).toEqual(new Uint8Array([97, 98]));
    await reader.cancel();
    expect(chunk).toHaveBeenCalledTimes(1);
    for (const path of ["paper.pdf", "sound.wav", "clip.webm", "icon.ico"]) {
      const preview = await application({ agentFiles: { chunk } as unknown as PdmuxServices["agentFiles"] })
        .handle(new Request(`http://localhost/hosts/host-1/files/download?path=${path}&inline=1`));
      expect(preview.headers.get("content-disposition")).toStartWith("inline;");
      await preview.body?.cancel();
    }
  });
  it("[TC-PDFILE-004] scopes a transfer history removal to the authenticated owner", async (): Promise<void> => {
    const remove = mock(async (): Promise<{ id: string }> => ({ id: "job" }));
    const url = "http://localhost/hosts/host-1/file-transfers/job";
    const response = await application({ fileTransfers: { remove } as unknown as PdmuxServices["fileTransfers"] })
      .handle(new Request(url, { method: "DELETE" }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: "job" });
    expect(remove).toHaveBeenCalledWith({ userId: "user-1", organizationId: "personal:user-1", hostId: "host-1" }, "job");
  });
  it("[TC-PDFILE-004] keeps transfer requests that wait for the host lock alive beyond the server idle timeout", async (): Promise<void> => {
    // Bun closes a silent connection on a 4-second tick, so with idleTimeout 1 a
    // request that answers after 5 seconds is cut unless its route lifts the timeout.
    const slow = <T>(value: T) => mock(async (): Promise<T> => { await Bun.sleep(5_000); return value; });
    const fileTransfers = {
      commit: slow({ id: "entry" }),
      reconcile: slow({ id: "entry" }),
      decide: slow({ id: "entry" }),
      remove: slow({ id: "job" }),
      get: slow({ id: "job" }),
    };
    const app = application({ fileTransfers: fileTransfers as unknown as PdmuxServices["fileTransfers"] }) as Elysia;
    app.listen({ hostname: "127.0.0.1", port: 0, idleTimeout: 1 });
    const base = `http://127.0.0.1:${app.server?.port}/hosts/host-1/file-transfers/job`;
    const call = (path: string, init: RequestInit): Promise<number | string> =>
      fetch(`${base}${path}`, init).then((response) => response.status, (error: unknown) => String(error));
    try {
      const [commit, reconcile, decision, remove, read] = await Promise.all([
        call("/entries/entry/commit", { method: "POST" }),
        call("/entries/entry/reconcile", { method: "POST" }),
        call("/entries/entry/decision", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "skip" }) }),
        call("", { method: "DELETE" }),
        call("", { method: "GET" }),
      ]);
      expect({ commit, reconcile, decision, remove }).toEqual({ commit: 200, reconcile: 200, decision: 200, remove: 200 });
      // A route that answers from the database keeps the server-wide timeout.
      expect(read).not.toBe(200);
    } finally { await app.stop(true); }
  }, 15_000);
  it("[TC-PDFILE-004] authorizes transfer chunks before reading and enforces the binary cap", async (): Promise<void> => {
    const owner = { userId: "user-1", organizationId: "personal:user-1", hostId: "host-1" };
    const get = mock(async (): Promise<unknown> => ({}));
    const chunk = mock(async (): Promise<unknown> => ({ offset: FILE_TRANSFER_CHUNK_BYTES }));
    const app = application({ fileTransfers: { get, chunk } as unknown as PdmuxServices["fileTransfers"] });
    const url = "http://localhost/hosts/host-1/file-transfers/job/entries/entry/chunk";
    const request = (size: number): Request => new Request(url, {
      method: "PUT", headers: { "content-type": "application/octet-stream", "x-transfer-offset": "1048576", "x-transfer-sha256": "digest" },
      body: new Uint8Array(size).fill(255),
    });
    const response = await app.handle(request(FILE_TRANSFER_CHUNK_BYTES));
    expect(response.status).toBe(200);
    expect(get).toHaveBeenCalledWith(owner, "job");
    expect(chunk).toHaveBeenCalledWith(owner, "job", "entry", 1048576, "digest", expect.any(Uint8Array));
    const large = await app.handle(request(FILE_TRANSFER_CHUNK_BYTES + 1));
    expect(large.status).toBe(413);
    expect(chunk).toHaveBeenCalledTimes(1);
    const denied = application({
      auth: { requireSession: async (): Promise<never> => { throw new AppException("UNAUTHORIZED", "Unauthorized", 401); } } as unknown as PdmuxServices["auth"],
      fileTransfers: { get, chunk } as unknown as PdmuxServices["fileTransfers"],
    });
    expect((await denied.handle(request(7))).status).toBe(401);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("[TC-PDFILE-004] validates transfer manifests and scopes creation from the session", async (): Promise<void> => {
    const create = mock(async (_owner: unknown, input: unknown): Promise<unknown> => input);
    const app = application({ fileTransfers: { create } as unknown as PdmuxServices["fileTransfers"] });
    const input = { id: "11111111-1111-4111-8111-111111111111", direction: "upload", basePath: "folder", selection: [] };
    const response = await app.handle(new Request("http://localhost/hosts/host-1/file-transfers", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
    }));
    expect(response.status).toBe(200);
    expect(create).toHaveBeenCalledWith({ userId: "user-1", organizationId: "personal:user-1", hostId: "host-1" }, input);
    const malformed = await app.handle(new Request("http://localhost/hosts/host-1/file-transfers/job/manifest", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ entries: [{ kind: "link" }] }),
    }));
    expect(malformed.status).toBe(422);
  });

  it("resolves the authenticated personal scope for host lists", async () => {
    const list = mock(async (scopeId: string) => [{ id: "host-1", scopeId }]);
    const response = await application({
      hosts: { list } as unknown as PdmuxServices["hosts"],
    }).handle(new Request("http://localhost/hosts"));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([{ id: "host-1", scopeId: "personal:user-1" }]);
    expect(list).toHaveBeenCalledWith("personal:user-1");
  });

  it("[TC-PDAUTO-036] sends the browser an ask without its questions and cut to 512 characters, and leaves the services' view whole", async () => {
    const plan = "x".repeat(ASK_TEXT_MAX);
    const questions = Array.from({ length: 4 }, (_, n) => ({ header: `Q${n}`, text: "Which one?", options: Array.from({ length: 8 }, (_, k) => ({ label: `option ${k}`, description: "d".repeat(512) })) }));
    const asked = (ask: Record<string, unknown>) => ({ name: "w", backend: "tmux", tmuxId: "$1", attached: 0, windows: 1, activity: muxActivitySchema.parse({ state: "waiting", source: "hook", profile: "claude", ask }) });
    const view = { id: "host-1", sessions: [
      asked({ kind: "plan", text: plan, path: "/plans/fix.md" }),
      asked({ kind: "question", text: "Which one?", questions }),
      asked({ kind: "permission", tool: "Bash", text: "ls" }),
      { name: "w4", backend: "tmux", tmuxId: "$4", attached: 0, windows: 1 },
    ] };
    const whole = structuredClone(view);
    const app = application({
      hosts: { list: mock(async () => [view]), getView: mock(async () => view) } as unknown as PdmuxServices["hosts"],
    });
    for (const path of ["/hosts", "/hosts/host-1"]) {
      const body = await (await app.handle(new Request(`http://localhost${path}`))).json() as unknown;
      const [host] = (Array.isArray(body) ? body : [body]) as Array<{ sessions: Array<{ activity?: { ask?: Record<string, unknown> } }> }>;
      const asks = host?.sessions.map((session) => session.activity?.ask);
      expect(asks?.[0]).toEqual({ kind: "plan", text: "x".repeat(512), path: "/plans/fix.md", questions: [], truncated: true });
      // Nothing of the text is lost, but the questions are, and the ask says so.
      expect(asks?.[1]).toEqual({ kind: "question", text: "Which one?", questions: [], truncated: true });
      // An ask the browser gets whole is not marked.
      expect(asks?.[2]).toEqual({ kind: "permission", tool: "Bash", text: "ls", questions: [] });
      expect(host?.sessions[3]).toEqual(view.sessions[3] as never);
      expect(new TextEncoder().encode(JSON.stringify(host)).length).toBeLessThan(2_048);
    }
    // The engine reads the services' view, which keeps the whole ask.
    expect(view).toEqual(whole);
    expect(whole.sessions.flatMap((session) => ("activity" in session ? [session.activity.ask?.questions.length] : []))).toEqual([0, 4, 0]);
  });

  it("[TC-PDAUTO-084] gives a session's transcript path only to a reader at the operate tier and above, and its conversation id to every member", async () => {
    const transcript = "/home/dev/.claude/projects/-work/3f1c 🦀.jsonl";
    const activity = muxActivitySchema.parse({ state: "busy", source: "hook", profile: "claude", conversation: { id: "3f1c", transcript } });
    const view = { id: "host-1", sessions: [{ name: "w", backend: "tmux", tmuxId: "$1", attached: 0, windows: 1, activity }] };
    const hosts = { list: mock(async () => [view]), getView: mock(async () => view) } as unknown as PdmuxServices["hosts"];
    const member: AuthSession = { user: { id: "user-2", role: "user", name: "M", email: "m@example.com" }, session: { activeOrganizationId: "org-1" } };
    const orgAdmin: AuthSession = { ...member, user: { ...member.user, role: "admin" } };
    const key = (tier: "read" | "write" | "admin"): AuthSession => ({ ...orgAdmin, apiKey: { keyId: "k1", name: "ci", userId: "user-2", tier, scopes: [], organizationId: "org-1" } });
    const row = { id: "d1", hostId: "host-1", backend: "tmux", sessionKey: "$1", action: "start", status: "sent", code: null, message: null, textBytes: 0, attempts: 1,
      activity, lines: [], via: "web", requestedByName: "M", createdAt: new Date(0), sentAt: null, finishedAt: null } as unknown as SessionDispatch;
    const cases: Array<[string, AuthSession, boolean]> = [
      ["personal fleet", session, true], ["fleet administrator", orgAdmin, true], ["write key", key("write"), true],
      ["member", member, false], ["read key", key("read"), false],
    ];
    for (const [who, as, reads] of cases) {
      const app = application({ hosts }, as);
      for (const path of ["/hosts", "/hosts/host-1"]) {
        const body = await (await app.handle(new Request(`http://localhost${path}`))).json() as unknown;
        const [host] = (Array.isArray(body) ? body : [body]) as Array<{ sessions: Array<{ activity: { conversation?: Record<string, unknown> } }> }>;
        expect([who, host?.sessions[0]?.activity.conversation]).toEqual([who, reads ? { id: "3f1c", transcript } : { id: "3f1c" }]);
      }
      expect([who, viewFor(as, row).activity?.conversation]).toEqual([who, reads ? { id: "3f1c", transcript } : { id: "3f1c" }]);
    }
    // What the services hold keeps it: only what a reader is given loses it.
    expect(view.sessions[0]?.activity.conversation).toEqual({ id: "3f1c", transcript });
    expect(row.activity?.conversation).toEqual({ id: "3f1c", transcript });
  });

  it("redeems a public enrollment with the client address the API resolved", async () => {
    const redeem = mock(async (code: string, ip: string | null) => ({ code, ip }));
    const response = await application({
      agentEnrollments: { redeem } as unknown as PdmuxServices["agentEnrollments"],
    }).handle(new Request("http://localhost/agent/enroll", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [CLIENT_ADDRESS_HEADER]: "203.0.113.7",
        "x-forwarded-for": "198.51.100.66",
      },
      body: JSON.stringify({ code: " enroll-code " }),
    }));

    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ code: "enroll-code", ip: "203.0.113.7" });
  });

  it("[TC-PDTERM-143] streams a ranged file response with resumable download headers", async () => {
    const chunk = mock(async (_scope: string, _host: string, _path: string, offset: number) => ({
      data: Buffer.from(offset === 1 ? "bc" : "abc").toString("base64"),
      size: 3,
      eof: true,
      error: null,
    }));
    const response = await application({
      agentFiles: { chunk } as unknown as PdmuxServices["agentFiles"],
    }).handle(new Request("http://localhost/hosts/host-1/files/download?path=log.txt", {
      headers: { range: "bytes=1-" },
    }));

    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 1-2/3");
    expect(response.headers.get("content-length")).toBe("2");
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    expect(await response.text()).toBe("bc");
    expect(chunk.mock.calls[0]?.[3]).toBe(1);
  });

  it("[TC-PDTERM-144] restricts inline content and prevents MIME sniffing", async () => {
    const chunk = mock(async () => ({
      data: Buffer.from("<svg/>").toString("base64"),
      size: 6,
      eof: true,
      error: null,
    }));
    const unsafe = await application({
      agentFiles: { chunk } as unknown as PdmuxServices["agentFiles"],
    }).handle(new Request("http://localhost/hosts/host-1/files/download?path=vector.svg&inline=1"));
    expect(unsafe.headers.get("content-disposition")?.startsWith("attachment;")).toBe(true);
    expect(unsafe.headers.get("x-content-type-options")).toBe("nosniff");

    const safe = await application({
      agentFiles: { chunk } as unknown as PdmuxServices["agentFiles"],
    }).handle(new Request("http://localhost/hosts/host-1/files/download?path=pixel.png&inline=1"));
    expect(safe.headers.get("content-disposition")?.startsWith("inline;")).toBe(true);
  });

  it("[TC-PDTERM-147] uploads request bodies to the agent in bounded chunks", async () => {
    const put = mock(async (
      _scope: string,
      _host: string,
      path: string,
      offset: number,
      data: Uint8Array,
      create: boolean,
    ) => ({ path, offset, bytes: data.byteLength, create, error: null }));
    const body = new Uint8Array(FS_CHUNK_BYTES + 3).fill(97);
    const response = await application({
      agentFiles: { put } as unknown as PdmuxServices["agentFiles"],
    }).handle(new Request("http://localhost/hosts/host-1/files/upload?path=data.bin", {
      method: "POST",
      body,
    }));

    expect(response.status).toBe(200);
    expect(put).toHaveBeenCalledTimes(2);
    expect(put.mock.calls[0]?.slice(0, 4)).toEqual(["personal:user-1", "host-1", "data.bin", 0]);
    expect(put.mock.calls[0]?.[4].byteLength).toBe(FS_CHUNK_BYTES);
    expect(put.mock.calls[0]?.[5]).toBe(true);
    expect(put.mock.calls[1]?.[3]).toBe(FS_CHUNK_BYTES);
    expect(put.mock.calls[1]?.[4].byteLength).toBe(3);
    expect(put.mock.calls[1]?.[5]).toBe(false);
  });

  it("[TC-PDTERM-148] forwards file deletion intent and rejects an empty path", async () => {
    const remove = mock(async (_scope: string, _host: string, path: string, recursive: boolean) => ({
      path,
      recursive,
      removed: 1,
      error: null,
    }));
    const audit = mock(async () => undefined);
    const app = application({
      agentFiles: { remove } as unknown as PdmuxServices["agentFiles"],
      audit: { recordRequest: audit } as unknown as PdmuxServices["audit"],
    });
    const response = await app.handle(new Request(
      "http://localhost/hosts/host-1/files?path=cache%2Fitem&recursive=1",
      { method: "DELETE" },
    ));
    expect(response.status).toBe(200);
    expect(remove).toHaveBeenCalledWith("personal:user-1", "host-1", "cache/item", true);
    expect(audit).toHaveBeenCalledWith(
      "host.files.delete",
      expect.any(Request),
      session,
      expect.objectContaining({ label: "cache/item", metadata: { recursive: true } }),
    );

    const empty = await app.handle(new Request("http://localhost/hosts/host-1/files", { method: "DELETE" }));
    expect(empty.status).toBe(400);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it("[TC-PDFILE-040] resolves printed paths in the caller's scope, every repeated path in order", async () => {
    const resolve = mock(async (_scope: string, _host: string, _session: string, paths: readonly string[]) =>
      paths.map((path) => ({ path, file: path === "a.ts" ? "work/a.ts" : null, temp: path === "/tmp/s/b.md" ? path : null })));
    const member: AuthSession = { user: { id: "user-2", role: "user", name: "U", email: "u@example.com" }, session: { activeOrganizationId: "org-9" } };
    const app = application({ agentFiles: { resolve } as unknown as PdmuxServices["agentFiles"] }, member);
    const response = await app.handle(new Request(
      "http://localhost/hosts/host-1/files/resolve?session=%243&path=a.ts&path=%2Fetc%2Fpasswd&path=%E2%80%A6%2F%ED%95%9C.md&path=%2Ftmp%2Fs%2Fb.md",
    ));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ entries: [
      { path: "a.ts", file: "work/a.ts", temp: null },
      { path: "/etc/passwd", file: null, temp: null },
      { path: "\u2026/\ud55c.md", file: null, temp: null },
      { path: "/tmp/s/b.md", file: null, temp: "/tmp/s/b.md" },
    ] });
    expect(resolve).toHaveBeenCalledWith("org-9", "host-1", "$3", ["a.ts", "/etc/passwd", "\u2026/\ud55c.md", "/tmp/s/b.md"]);
  });

  it("[TC-PDWEB-157] reads under the temporary folder only when the request says root=temp", async () => {
    const read = mock(async (_scope: string, _host: string, path: string, _temp?: boolean) => ({ path, lines: ["x"], binary: false, truncated: false, bytes: 1, error: null }));
    const chunk = mock(async (_scope: string, _host: string, _path: string, _offset: number, _length: number, _temp?: boolean) => ({
      data: Buffer.from("ab").toString("base64"), size: 2, eof: true, error: null,
    }));
    const app = application({ agentFiles: { read, chunk } as unknown as PdmuxServices["agentFiles"] });
    await app.handle(new Request("http://localhost/hosts/host-1/files/content?path=%2Ftmp%2Fs%2Fa.md&root=temp"));
    await app.handle(new Request("http://localhost/hosts/host-1/files/content?path=a.md"));
    await app.handle(new Request("http://localhost/hosts/host-1/files/content?path=a.md&root=elsewhere"));
    expect(read.mock.calls.map((call) => [call[2], call[3]])).toEqual([["/tmp/s/a.md", true], ["a.md", false], ["a.md", false]]);
    const download = await app.handle(new Request("http://localhost/hosts/host-1/files/download?path=%2Ftmp%2Fs%2Fa.md&root=temp&inline=1"));
    expect(download.status).toBe(200);
    expect(chunk.mock.calls[0]?.[5]).toBe(true);
    await app.handle(new Request("http://localhost/hosts/host-1/files/download?path=a.md"));
    expect(chunk.mock.calls[1]?.[5]).toBe(false);
  });

  it("[TC-PDFILE-040] refuses a resolve with no session, no path, or past the caps, without asking the host", async () => {
    const resolve = mock(async () => []);
    const app = application({ agentFiles: { resolve } as unknown as PdmuxServices["agentFiles"] });
    const nine = Array.from({ length: 9 }, (_, index) => `path=f${index}`).join("&");
    for (const query of [
      "path=a.ts",
      "session=&path=a.ts",
      `session=${"s".repeat(129)}&path=a.ts`,
      "session=%243",
      "session=%243&path=",
      `session=%243&path=${"p".repeat(513)}`,
      `session=%243&${nine}`,
    ]) {
      const response = await app.handle(new Request(`http://localhost/hosts/host-1/files/resolve?${query}`));
      expect({ query, status: response.status, body: await response.json() }).toEqual({ query, status: 400, body: { error: { code: "FILE_RESOLVE_INVALID" } } });
    }
    expect(resolve).not.toHaveBeenCalled();
    const eight = Array.from({ length: 8 }, (_, index) => `path=f${index}`).join("&");
    expect((await app.handle(new Request(`http://localhost/hosts/host-1/files/resolve?session=%243&${eight}&x=${"p".repeat(512)}`))).status).toBe(200);
  });

  it("[TC-PDFILE-040] carries the files refusals through unchanged", async () => {
    const resolve = mock(async () => { throw new AppException("HOST_FILES_UNSUPPORTED", "old agent", 409); });
    const response = await application({ agentFiles: { resolve } as unknown as PdmuxServices["agentFiles"] })
      .handle(new Request("http://localhost/hosts/host-1/files/resolve?session=%243&path=a.ts"));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: { code: "HOST_FILES_UNSUPPORTED" } });
  });

  it("passes the complete Web Standard request to the MCP transport", async () => {
    const handle = mock(async (request: Request) => Response.json({ method: request.method }, {
      status: 401,
      headers: { "www-authenticate": "Bearer" },
    }));
    const response = await application({
      mcp: { handle, setShareTools: () => undefined, setPeople: () => undefined, setTeamTools: () => undefined } as unknown as PdmuxServices["mcp"],
    }).handle(new Request("http://localhost/mcp", { method: "DELETE" }));

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe("Bearer");
    expect(await response.json()).toEqual({ method: "DELETE" });
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it("[TC-PDMCP-061] preserves raw MCP JSON for the transport when the desktop routing hook is installed", async () => {
    const payload = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "boundary-test", version: "1" } } };
    const handle = mock(async (request: Request): Promise<Response> => {
      expect(request.bodyUsed).toBe(false);
      return Response.json(await request.json());
    });
    const response = await application({ mcp: { handle, setShareTools: () => undefined, setPeople: () => undefined, setTeamTools: () => undefined } as unknown as PdmuxServices["mcp"] })
      .handle(new Request("http://localhost/mcp", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
      }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(payload);
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it("[TC-PDHOST-033] answers 503 before pdmux's database connects and keeps serving the agent kit", async () => {
    const list = mock(async () => []);
    const redeem = mock(async () => ({}));
    const handle = mock(async () => Response.json({}));
    const manifest = mock(async () => Response.json({ version: "kit" }));
    const app = application({
      database: { assertReady: (): void => { throw databaseUnavailable(); } } as unknown as PdmuxServices["database"],
      hosts: { list } as unknown as PdmuxServices["hosts"],
      agentEnrollments: { redeem } as unknown as PdmuxServices["agentEnrollments"],
      mcp: { handle, setShareTools: () => undefined, setPeople: () => undefined, setTeamTools: () => undefined } as unknown as PdmuxServices["mcp"],
      agentKit: { manifest } as unknown as PdmuxServices["agentKit"],
    });

    for (const request of [
      new Request("http://localhost/hosts"),
      new Request("http://localhost/fleet/events"),
      new Request("http://localhost/agent/enroll", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "pdmxe_ABCDE-FGHJK-MNPQR-STVWX" }),
      }),
      new Request("http://localhost/mcp", { method: "POST" }),
    ]) {
      const response = await app.handle(request);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: { code: "DATABASE_UNAVAILABLE" } });
    }
    expect(list).not.toHaveBeenCalled();
    expect(redeem).not.toHaveBeenCalled();
    expect(handle).not.toHaveBeenCalled();

    const kit = await app.handle(new Request("http://localhost/agent-kit/manifest"));
    expect(kit.status).toBe(200);
    expect(manifest).toHaveBeenCalledTimes(1);
  });
});
