import { describe, expect, it } from "bun:test";
import { RuntimeRecovery, recoverySteps, type RecoveryParts, type RuntimeRecoveryOptions } from "./runtime-recovery.js";
import { appPermission, guardNavigation, type GuardedContents } from "./security.js";

const FIRST = "http://127.0.0.1:4100", SECOND = "http://127.0.0.1:4200", THIRD = "http://127.0.0.1:4300";

/** A runtime whose restarts answer with these addresses in turn (an Error: it does not start). */
function recovery(restarts: Array<string | Error>, steps: RuntimeRecoveryOptions["steps"]) {
  const log: string[] = [], waits: number[] = [];
  const state = { quitting: false, gaveUp: 0 };
  const made = new RuntimeRecovery({
    restart: async () => { const next = restarts.shift(); if (next === undefined || next instanceof Error) throw next ?? new Error("no more"); return next; },
    steps,
    gaveUp: () => { state.gaveUp += 1; },
    quitting: () => state.quitting,
    failed: (action) => { log.push(action); },
    delay: async (ms) => { waits.push(ms); },
  });
  return { made, log, waits, state };
}

describe("[TC-PDDESKTOP-087] every step after a runtime restart runs", () => {
  it.each([0, 1, 2])("also when step %i fails, and the failure is named", async (broken) => {
    const ran: string[] = [];
    const { made, log, state } = recovery([SECOND], (url) => ["sign in", "connect", "open"].map((action, at) => ({
      action,
      run: async () => { ran.push(`${action} ${url}`); if (at === broken) throw new Error("the server is away"); },
    })));
    await made.exited();
    expect(ran).toEqual([`sign in ${SECOND}`, `connect ${SECOND}`, `open ${SECOND}`]);
    expect(log).toEqual([["sign in", "connect", "open"][broken]!]);
    expect(state.gaveUp).toBe(0);
  });

  it("tries again when the runtime itself does not start, and says so after the third time", async () => {
    const opened: string[] = [];
    const steps = (url: string) => [{ action: "open", run: () => opened.push(url) }];
    const second = recovery([new Error("port"), SECOND], steps);
    await second.made.exited();
    expect(opened).toEqual([SECOND]);
    expect(second.waits).toEqual([1_000, 2_000]);
    const never = recovery([], steps);
    await never.made.exited();
    expect([never.waits.length, never.state.gaveUp, opened.length]).toEqual([3, 1, 1]);
  });

  it("restarts once when both processes end, and never opens the address of a runtime that ended again", async () => {
    const opened: string[] = [];
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const { made, waits } = recovery([SECOND, THIRD], (url) => [
      { action: "agent", run: () => (url === SECOND ? held : undefined) },
      { action: "open", run: () => opened.push(url) },
    ]);
    const first = made.exited();
    await made.exited();
    await Bun.sleep(0);
    expect(waits).toHaveLength(1);
    // The new runtime ends while the agent is still starting.
    await made.exited();
    release();
    await first;
    expect(opened).toEqual([THIRD]);
  });

  it("does nothing while the app quits", async () => {
    const { made, waits, state } = recovery([SECOND], () => { throw new Error("no step"); });
    state.quitting = true;
    await made.exited();
    expect([waits.length, state.gaveUp]).toEqual([0, 0]);
  });
});

describe("[TC-PDDESKTOP-087] the window's rules follow the address of the restarted runtime", () => {
  it("navigation inside the app", () => {
    let appUrl = FIRST;
    let navigate!: (event: { preventDefault(): void }, url: string) => void;
    const external: string[] = [];
    const contents: GuardedContents = { setWindowOpenHandler: () => undefined, on: (_event, listener) => { navigate = listener; } };
    guardNavigation(contents, () => appUrl, (url) => external.push(url));
    const allowed = (url: string): boolean => { let prevented = false; navigate({ preventDefault: () => { prevented = true; } }, url); return !prevented; };
    expect([allowed(`${FIRST}/hosts`), allowed(`${SECOND}/hosts`)]).toEqual([true, false]);
    appUrl = SECOND;
    expect([allowed(`${FIRST}/hosts`), allowed(`${SECOND}/hosts`)]).toEqual([false, true]);
    expect(allowed("https://docs.example.test/")).toBe(false);
    expect(external).toEqual(["https://docs.example.test/"]);
  });

  it("permissions", () => {
    let appUrl = FIRST;
    const own = {};
    const may = appPermission(own, () => true, () => appUrl);
    const asks = (permission: string, url: string, contents: unknown = own): boolean => may(contents, permission, { isMainFrame: true, requestingUrl: `${url}/` });
    appUrl = SECOND;
    for (const permission of ["local-fonts", "clipboard-sanitized-write"]) {
      expect([asks(permission, FIRST), asks(permission, SECOND), asks(permission, SECOND, {})]).toEqual([false, true, false]);
    }
    expect(asks("media", SECOND)).toBe(false);
  });
});

describe("[TC-PDDESKTOP-090] a runtime that ends again while it is being restarted", () => {
  it("is started once more, and its dead address is never opened", async () => {
    const opened: string[] = [], urls = [SECOND, THIRD];
    const made: RuntimeRecovery = new RuntimeRecovery({
      // Healthy, and its API ends before the restart has answered.
      restart: async () => { if (urls.length === 2) void made.exited(); return urls.shift()!; },
      steps: (url) => [{ action: "open", run: () => opened.push(url) }],
      gaveUp: () => { throw new Error("gave up"); },
      quitting: () => false, failed: () => undefined, delay: async () => undefined,
    });
    await made.exited();
    expect([urls, opened]).toEqual([[], [THIRD]]);
  });
});

describe("[TC-PDDESKTOP-091] the window does not wait for this computer's agent", () => {
  const parts = (ran: string[], agent: () => unknown): RecoveryParts => ({
    follow: () => ran.push("follow"), signIn: () => ran.push("sign in"), resumeServer: () => ran.push("server"),
    openWindow: () => ran.push("window"), startAgent: () => { ran.push("agent"); return agent(); }, reconcileLink: () => ran.push("link"),
  });

  it("opens after the sign-in and before the agent, which may fail", async () => {
    const ran: string[] = [];
    const { made, log } = recovery([SECOND], () => recoverySteps(parts(ran, () => Promise.reject(new Error("no agent")))));
    await made.exited();
    expect(ran).toEqual(["follow", "sign in", "server", "window", "agent", "link"]);
    expect(log).toEqual(["Start the local agent again"]);
  });

  it("is open while the agent is still starting", async () => {
    const ran: string[] = [];
    let release = (): void => undefined;
    const { made } = recovery([SECOND], () => recoverySteps(parts(ran, () => new Promise<void>((resolve) => { release = resolve; }))));
    const restarted = made.exited();
    await Bun.sleep(0);
    expect(ran).toContain("window");
    expect(ran).not.toContain("link");
    release();
    await restarted;
  });
});
