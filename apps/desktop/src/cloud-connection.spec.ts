import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StackManager } from "./stack-manager.js";

/** What the shell tells the local API about the server sign-in; the auth client and the saved file are the real ones. */
const APP = "http://127.0.0.1:4100", SERVER = "https://server.example.test";
const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
let keychain = true;
const encryptString = (value: string): Buffer => Buffer.from(`enc:${value}`);
const electron = {
  app: { isPackaged: false, userAgentFallback: "test" },
  ipcMain: {
    handle: (name: string, fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown): void => { handlers.set(name, fn); },
    removeHandler: (name: string): void => { handlers.delete(name); },
  },
  safeStorage: {
    isEncryptionAvailable: (): boolean => keychain,
    getSelectedStorageBackend: (): string => "gnome_libsecret",
    encryptString,
    decryptString: (value: Buffer): string => { const text = value.toString(); if (!text.startsWith("enc:")) throw new Error("Error while decrypting the ciphertext"); return text.slice(4); },
  },
  shell: {}, dialog: {}, net: {}, session: {}, protocol: {},
};
mock.module("electron", () => ({ ...electron, default: electron }));
const { CloudConnection } = await import("./cloud-connection.js");

let folder: string;
let cloud: InstanceType<typeof CloudConnection>;
/** The app's server connection; `timeoutMs`: how long it waits for an answer of the server. */
let open: (timeoutMs?: number) => InstanceType<typeof CloudConnection>;
let told: string[];
let refuse: Record<string, number>;
let endings: number;
/** What the local API answers an action with. */
let answers: Record<string, unknown>;
/** How often the shell heard that the local API is connected. */
let connections: number;
const window = { webContents: { mainFrame: { url: `${APP}/` }, send: () => undefined } } as unknown as BrowserWindow;
const event = { sender: window.webContents, senderFrame: window.webContents.mainFrame } as unknown as IpcMainInvokeEvent;
const jar = (entries: Record<string, unknown>): string => encryptString(JSON.stringify(entries)).toString("base64");
const signedInJar = (): string => jar({ "better-auth.session_token": { value: "token", expires: null } });
const sessionFile = (): string => join(folder, `cloud-session-${createHash("sha256").update("profile").digest("hex")}.encrypted`);
const save = (value: unknown): Promise<void> => writeFile(sessionFile(), encryptString(JSON.stringify(value)));

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "pdmux-cloud-"));
  told = []; refuse = {}; endings = 0; keychain = true; answers = {}; connections = 0;
  const stack = { control: async (action: string): Promise<unknown> => {
    told.push(action);
    if (refuse[action]) throw Object.assign(new Error("refused"), { status: refuse[action] });
    return answers[action] ?? {};
  } } as unknown as StackManager;
  open = (timeoutMs) => new CloudConnection(window, stack, APP, folder, "profile", async () => undefined, SERVER,
    { connected: () => { connections += 1; }, beforeSessionEnds: async () => undefined, sessionEnded: () => { endings += 1; } }, timeoutMs);
  cloud = open();
});
// The session file may still be on its way to the disk.
afterEach(async () => { cloud.close(); mock.restore(); await (cloud as unknown as { write: Promise<void> }).write; await rm(folder, { recursive: true }); });

describe("[TC-PDDESKTOP-075] the shell says at launch whether there is a sign-in to use", () => {
  const unusable: Array<[string, () => Promise<unknown>]> = [
    ["nothing saved", async () => undefined],
    ["a saved session without a cookie", () => save({ url: SERVER, values: [] })],
    ["an emptied cookie jar", () => save({ url: SERVER, values: [["better-auth.cookie", jar({})]] })],
    ["a file the keychain cannot open", () => writeFile(sessionFile(), "somebody else's")],
    ["a cookie the keychain cannot open", () => save({ url: SERVER, values: [["better-auth.cookie", Buffer.from("foreign").toString("base64")]] })],
    ["an address that is not a server's", () => save({ url: "http://server.example.test", values: [["better-auth.cookie", signedInJar()]] })],
    ["no keychain", async () => { await save({ url: SERVER, values: [["better-auth.cookie", signedInJar()]] }); keychain = false; }],
  ];
  it.each(unusable)("signed out: %s", async (_name, prepare) => {
    await prepare();
    await cloud.initialize();
    expect(told).toEqual(["signed-out"]);
    expect(cloud.signedIn()).toBe(false);
    // The local API was restarted after a crash: it is told again, and does not have to remember.
    await cloud.setAppUrl(APP);
    expect(told).toEqual(["signed-out", "signed-out"]);
  });
  it("says that it holds a saved session before it connects, also while the server is away", async () => {
    await save({ url: SERVER, values: [["better-auth.cookie", signedInJar()]] });
    refuse = { connect: 409 };
    await cloud.initialize();
    await Bun.sleep(0);
    expect(told).toEqual(["saved-session", "connect"]);
  });
  it("connects although the local API did not take that", async () => {
    await save({ url: SERVER, values: [["better-auth.cookie", signedInJar()]] });
    refuse = { "saved-session": 500 };
    spyOn(process.stderr, "write").mockReturnValue(true);
    await cloud.initialize();
    await Bun.sleep(0);
    expect(told).toEqual(["saved-session", "connect"]);
  });
  it("starts the app when the local API does not take the message", async () => {
    refuse = { "signed-out": 500 };
    const written = spyOn(process.stderr, "write").mockReturnValue(true);
    await cloud.initialize();
    expect(written).toHaveBeenCalledTimes(1);
  });
});

describe("[TC-PDDESKTOP-086] the server connection after the local runtime was started again", () => {
  it("does not hold the window back while the server is away, and keeps trying", async () => {
    await save({ url: SERVER, values: [["better-auth.cookie", signedInJar()]] });
    await cloud.initialize();
    await Bun.sleep(0);
    const timers: Array<() => void> = [];
    spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void) => { timers.push(run); return 0; }) as unknown as typeof setTimeout);
    told.length = 0; refuse = { connect: 409 };
    await cloud.setAppUrl("http://127.0.0.1:4200");
    await Promise.resolve(); await Promise.resolve();
    // As at launch: the new local API first hears that there is a sign-in.
    expect(told).toEqual(["saved-session", "connect"]);
    for (const attempt of [3, 4]) {
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      expect(timers).toHaveLength(1);
      timers.splice(0)[0]!();
      expect(told).toHaveLength(attempt);
    }
    refuse = {};
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    timers.splice(0)[0]!();
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    expect(timers).toEqual([]);
    expect(endings).toBe(0);
  });
  it("answers the page at the new address, and no longer at the old one", async () => {
    await cloud.initialize();
    await cloud.setAppUrl("http://127.0.0.1:4200");
    await expect(handlers.get("pdmux:connection:open")!(event, "account") as Promise<unknown>).rejects.toThrow("Desktop origin required");
  });
});

it.each([
  ["refused", async (): Promise<Response> => Response.json({ message: "deploying" }, { status: 503 })],
  ["could not be sent", async (): Promise<Response> => { throw new TypeError("fetch failed"); }],
])("[TC-PDDESKTOP-074] a workspace switch that %s goes back to the sign-in it had", async (_name, answer) => {
  await save({ url: SERVER, values: [["better-auth.cookie", signedInJar()]] });
  await cloud.initialize();
  spyOn(globalThis, "fetch").mockImplementation(Object.assign(answer, { preconnect: (): void => {} }));
  // The auth client sends requests from Electron's main process only.
  Object.defineProperty(process, "type", { value: "browser", configurable: true });
  try { await expect(handlers.get("pdmux:connection:workspace")!(event, "org-2") as Promise<unknown>).rejects.toThrow("Workspace selection failed"); }
  finally { Reflect.deleteProperty(process, "type"); }
  expect(told).toEqual(["saved-session", "connect", "pause", "connect"]);
});

it.each([
  ["tries again when the server is only away", 409, 3, 0],
  ["ends the sign-in when the server refused it", 401, 2, 1],
])("[TC-PDDESKTOP-074] a workspace switch whose connect fails %s", async (_name, status, connects, ended) => {
  await save({ url: SERVER, values: [["better-auth.cookie", signedInJar()]] });
  await cloud.initialize();
  await Bun.sleep(0);
  const timers: Array<() => void> = [];
  spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void) => { timers.push(run); return 0; }) as unknown as typeof setTimeout);
  (cloud as unknown as { client: object }).client = { getCookie: () => "token", $fetch: async () => ({ data: {}, error: null }) };
  refuse = { connect: status };
  await expect(handlers.get("pdmux:connection:workspace")!(event, "org-2") as Promise<unknown>).rejects.toThrow("refused");
  refuse = {};
  for (const run of timers.splice(0)) run();
  expect(told.filter((action) => action === "connect")).toHaveLength(connects);
  expect(told).not.toContain("disconnect");
  expect(endings).toBe(ended);
});

/** The status of the local API after the server moved the sign-in to another workspace by itself. */
const LEFT = { signedIn: true, connected: false, workspaceLeft: true };
describe("[TC-PDDESKTOP-105] the workspace the server names after a switch is compared with the chosen one", () => {
  const choose = (organizationId: string | null): Promise<unknown> => handlers.get("pdmux:connection:workspace")!(event, organizationId) as Promise<unknown>;
  /** What the local API answers a connect with: its status, in the workspace the server named. */
  const inWorkspace = (scopeId: string | null): void => { answers = { connect: { connected: true, userId: "u1", scopeId, organizations: [] } }; };
  beforeEach(async () => {
    await save({ url: SERVER, values: [["better-auth.cookie", signedInJar()]] });
    await cloud.initialize();
    await Bun.sleep(0);
    (cloud as unknown as { client: object }).client = { getCookie: () => "token", $fetch: async () => ({ data: {}, error: null }) };
    told.length = 0; connections = 0;
  });

  it.each<[string, string | null, string]>([
    ["an organization, and stays in the personal one", "org-2", "personal:u1"],
    ["an organization, and stays in another", "org-2", "org-1"],
    ["the personal one, and stays in an organization", null, "org-1"],
    ["the personal one, and is in somebody else's", null, "personal:u2"],
  ])("fails when the server is asked for %s", async (_name, chosen, scopeId) => {
    inWorkspace(scopeId);
    await expect(choose(chosen)).rejects.toThrow("The server is in another workspace");
    // Signed in and connected to the workspace it is in, which the app hears as after any connect.
    expect([told, connections, endings, cloud.signedIn()]).toEqual([["pause", "connect"], 1, 0, true]);
    inWorkspace(chosen ?? "personal:u1");
    await expect(choose(chosen)).resolves.toEqual({ connected: true });
  });

  it.each<[string, string | null, string | null]>([
    ["the organization", "org-2", "org-2"],
    ["the personal one", null, "personal:u1"],
    ["nothing it could be compared with", "org-2", null],
  ])("succeeds when the server names %s", async (_name, chosen, scopeId) => {
    inWorkspace(scopeId);
    await expect(choose(chosen)).resolves.toEqual({ connected: true });
  });

  it("does not take a server that is away meanwhile for one in another workspace, and connects when it is back", async () => {
    const timers: Array<() => void> = [];
    spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void) => { timers.push(run); return 0; }) as unknown as typeof setTimeout);
    inWorkspace("personal:u1"); refuse = { connect: 409 };
    await expect(choose("org-2")).rejects.toThrow("refused");
    inWorkspace("org-2"); refuse = {};
    expect(timers).toHaveLength(1);
    timers[0]!();
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    expect([told, connections, endings]).toEqual([["pause", "connect", "connect"], 1, 0]);
  });

  it.each<[string, string, () => Promise<Response>]>([
    ["never answers, and stayed where it was", "personal:u1", () => new Promise(() => undefined)],
    ["never answers, and made the change", "org-2", () => new Promise(() => undefined)],
    ["stops in the middle of its answer", "personal:u1", async () => new Response(new ReadableStream({ start: (body) => { body.enqueue(new TextEncoder().encode("{")); } }), { headers: { "content-type": "application/json" } })],
  ])("fails in a limited time when the server takes the request and %s, and reads where the server is", async (_name, scopeId, answer) => {
    cloud.close();
    cloud = open(20);
    await cloud.initialize();
    await Bun.sleep(0);
    told.length = 0; connections = 0;
    inWorkspace(scopeId);
    const asked: string[] = [];
    // As a real one, it ends when it is told to, also while its answer is read.
    spyOn(globalThis, "fetch").mockImplementation(Object.assign((url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      asked.push(new URL(String(url)).pathname);
      const ended = new Promise<never>((_resolve, reject) => { init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)); });
      return Promise.race([answer(), ended]).then((response) => new Response(response.body?.pipeThrough(new TransformStream(), { signal: init!.signal! }), response));
    }, { preconnect: (): void => {} }));
    Object.defineProperty(process, "type", { value: "browser", configurable: true });
    try { await expect(Promise.race([choose("org-2"), Bun.sleep(2_000).then(() => "still waiting")])).rejects.toThrow("Workspace selection failed"); }
    finally { Reflect.deleteProperty(process, "type"); }
    await Bun.sleep(0);
    // Connected again by what the server says now: its workspace is in the status the page reads.
    expect([asked, told, connections, endings, cloud.signedIn()]).toEqual([["/api/auth/organization/set-active"], ["pause", "connect"], 1, 0, true]);
  });

  it("[TC-PDDESKTOP-113] connects again with the same sign-in when the server moved it by itself, and keeps trying", async () => {
    const timers: Array<() => void> = [];
    spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void) => { timers.push(run); return 0; }) as unknown as typeof setTimeout);
    const settled = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });
    refuse = { connect: 409 };
    expect(await cloud.connectionOver(async () => LEFT)).toBe(true);
    await settled();
    expect([told, connections, endings, timers.length]).toEqual([["connect"], 0, 0, 1]);
    refuse = {};
    timers[0]!();
    await settled();
    // Heard as after any connect: the link of this computer is made in the new workspace.
    expect([told, connections, endings, cloud.signedIn()]).toEqual([["connect", "connect"], 1, 0, true]);
  });

  describe("[TC-PDDESKTOP-116] a status answer that was asked for before a switch by hand", () => {
    /** An answer on its way, and the way to let it arrive. */
    const asked = (status: object): { over: Promise<boolean>; arrive: () => void } => {
      let arrive = (): void => undefined;
      const over = cloud.connectionOver(() => new Promise((resolve) => { arrive = () => resolve(status); }));
      return { over, arrive: () => arrive() };
    };
    it.each<[string, object]>([["the workspace was left", LEFT], ["the sign-in ended", { signInEnded: true }]])("says %s, and is over with the switch", async (_name, status) => {
      inWorkspace("org-2");
      const old = asked(status);
      await choose("org-2");
      old.arrive();
      expect(await old.over).toBe(false);
      await Bun.sleep(0);
      // One connect, the switch's own; and the windows opened since stay.
      expect([told, connections]).toEqual([["pause", "connect"], 1]);
    });
    it("is not taken while the switch is under way, nor one asked for during it", async () => {
      inWorkspace("org-2");
      let go = (): void => undefined;
      const held = new Promise<void>((resolve) => { go = resolve; });
      (cloud as unknown as { client: object }).client = { getCookie: () => "token", $fetch: async () => { await held; return { data: {}, error: null }; } };
      const before = asked(LEFT);
      const switched = choose("org-2");
      await Bun.sleep(0);
      const during = asked(LEFT);
      before.arrive();
      expect(await before.over).toBe(false);
      go();
      await switched;
      during.arrive();
      expect(await during.over).toBe(false);
      expect([told, connections]).toEqual([["pause", "connect"], 1]);
    });
    it("is not taken when another sign-in was started, and the next answer is, also after a switch that failed", async () => {
      const old = asked(LEFT);
      (cloud as unknown as { generation: number }).generation += 1;
      old.arrive();
      expect([await old.over, told]).toEqual([false, []]);
      refuse = { pause: 500 };
      await expect(choose("org-2")).rejects.toThrow("refused");
      refuse = {}; told.length = 0;
      expect([await cloud.connectionOver(async () => LEFT), await cloud.connectionOver(async () => ({ signedIn: true }))]).toEqual([true, false]);
      await Bun.sleep(0);
      expect(told).toEqual(["connect"]);
    });
  });

  it.each<[string, number, number]>([["is not repeated beside the switch", 409, 0], ["still says that the sign-in ended", 401, 1]])(
    "[TC-PDDESKTOP-116] an automatic connect that a switch by hand cuts off %s", async (_name, status, ended) => {
      const timers: number[] = [];
      let cut = (): void => undefined;
      const stack = (cloud as unknown as { stack: { control: (action: string) => Promise<unknown> } }).stack, answer = stack.control;
      // As the local API: a pause ends the connect that waits for the server, which then fails.
      stack.control = (action) => {
        if (action === "connect" && !told.includes("connect")) { told.push(action); return new Promise((_resolve, reject) => { cut = () => reject(Object.assign(new Error("refused"), { status })); }); }
        if (action === "pause") cut();
        return answer(action);
      };
      expect(await cloud.connectionOver(async () => LEFT)).toBe(true);
      spyOn(globalThis, "setTimeout").mockImplementation(((_run: () => void, ms: number) => { timers.push(ms); return 0; }) as unknown as typeof setTimeout);
      inWorkspace("org-2");
      await choose("org-2");
      expect([told, timers, connections, endings]).toEqual([["connect", "pause", "connect"], [], 1, ended]);
    });

  it("says nothing of the workspace when another sign-in was started meanwhile", async () => {
    const shell = cloud as unknown as { generation: number };
    answers = { get connect() { shell.generation += 1; return { connected: true, userId: "u1", scopeId: "personal:u1" }; } };
    await expect(choose("org-2")).rejects.toThrow("Desktop connection was cancelled");
  });
});
