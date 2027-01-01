import { describe, expect, it, vi } from "vitest";
import type { DesktopStatusView } from "../src/lib/desktop";
import { DesktopSession } from "../src/lib/desktop/session.svelte";

const IN: DesktopStatusView = { local: true, connected: true, signedIn: true, signInEnded: false, user: { id: "u1", name: "Robin", email: "robin@example.test" } };
const ENDED: DesktopStatusView = { local: true, connected: false, signedIn: false, signInEnded: true, user: null };

function session(initial: DesktopStatusView, answers: DesktopStatusView[]) {
  const reload = vi.fn(async (_signInChanged: boolean) => undefined);
  const connect = vi.fn(async () => undefined);
  const disconnect = vi.fn(async () => undefined);
  const made = new DesktopSession(initial, {
    reload,
    read: async () => Response.json(answers.length > 1 ? answers.shift() : answers[0]),
    bridge: () => ({ connect, disconnect, authenticate: async () => undefined, workspace: async () => undefined, open: async () => undefined }),
  });
  return { made, reload, connect, disconnect };
}

describe("[TC-PDDESKTOP-079] the page reads again when the app signs in or out", () => {
  it("says so once, and not for a server that is only away", async () => {
    const { made, reload } = session(IN, [{ ...IN, error: "DESKTOP_SERVER_UNAVAILABLE" }, ENDED, ENDED]);
    await made.refresh();
    expect(reload).not.toHaveBeenCalled();
    await made.refresh();
    await made.refresh();
    expect(reload.mock.calls).toEqual([[true]]);
    expect(made.status.signInEnded).toBe(true);
  });

  it("reads again without a sign-in change when only the workspace changed", async () => {
    const { made, reload } = session(IN, [{ ...IN, scopeId: "s2" }]);
    await made.refresh();
    expect(reload.mock.calls).toEqual([[false]]);
  });
});

describe("[TC-PDDESKTOP-080] the notice's button signs in as the account menu does", () => {
  it("opens the sign-in window and asks the shell to connect", async () => {
    const { made, connect } = session(ENDED, [ENDED]);
    await made.signIn();
    expect(connect).toHaveBeenCalledTimes(1);
    expect(made.loginOpen).toBe(true);
  });

  const AWAY = { ...IN, connected: false };
  it.each([
    ["leaves a sign-in that holds while its server is away", AWAY, 0],
    ["ends the sign-in that was started", ENDED, 1],
    ["ends it on an API that only says whether it is connected", { local: true, connected: false }, 1],
    ["ends nothing on such an API while it is connected", { local: true, connected: true }, 0],
  ] as const)("giving up the window %s", async (_name, status, ended) => {
    const { made, connect, disconnect } = session(status, [status]);
    connect.mockRejectedValue(new Error("fetch failed"));
    await made.signIn();
    await made.closeLogin();
    expect(made.loginOpen).toBe(false);
    expect(disconnect).toHaveBeenCalledTimes(ended);
  });

  it("closes the window once the server answers as signed in", async () => {
    const { made } = session(ENDED, [IN]);
    await made.signIn();
    expect(made.loginOpen).toBe(false);
    expect(made.status.signedIn).toBe(true);
  });
});
