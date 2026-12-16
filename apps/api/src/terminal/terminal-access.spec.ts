import { describe, expect, it } from "bun:test";
import { databaseUnavailable } from "../auth/database-outage";
import type { AuthSession } from "../auth/auth.service";
import { AppException } from "../common/app-exception";
import { DesktopRouter, type TerminalSocket } from "../desktop/desktop-router";
import { PdmuxGateway } from "../pdmux/pdmux.gateway";
import type { PdmuxServices } from "../pdmux/pdmux.services";
import { ACCESS_ENDED_CLOSE, credentialsOf, terminalAccess, type TerminalAccess } from "./terminal-access";

const session = (id = "user-1"): AuthSession => ({ user: { id }, session: {} });
const inOrganization = { userId: "user-1", scopeId: "org-1" };
const personal = { userId: "user-1", scopeId: "personal:user-1" };
const answers = <T>(value: T) => async (): Promise<T> => value;
const fails = (error: unknown) => async (): Promise<never> => { throw error; };

describe("whether a person may still use their open terminal", () => {
  it("[TC-PDAUTO-223] nothing but a definite no ends it", async () => {
    const cases: Array<[string, TerminalAccess, Promise<TerminalAccess>]> = [
      ["a member", "held", terminalAccess(inOrganization, answers(session()), answers(true))],
      ["their own host", "held", terminalAccess(personal, answers(session()), fails(new Error("not asked")))],
      ["no session", "ended", terminalAccess(inOrganization, answers(null), answers(true))],
      ["somebody else's session", "ended", terminalAccess(inOrganization, answers(session("user-2")), answers(true))],
      ["not a member", "ended", terminalAccess(inOrganization, answers(session()), answers(false))],
      ["a key that is refused", "ended", terminalAccess(personal, fails(new AppException("API_KEY_FORBIDDEN", "no", 403)), answers(true))],
      ["no database for the session", "unknown", terminalAccess(inOrganization, fails(databaseUnavailable()), answers(true))],
      ["no database for the membership", "unknown", terminalAccess(inOrganization, answers(session()), fails(new Error("ECONNREFUSED")))],
      ["a limit on lookups", "unknown", terminalAccess(inOrganization, fails(new AppException("RATE_LIMIT_EXCEEDED", "wait", 429)), answers(true))],
    ];
    for (const [what, expected, given] of cases) expect([what, await given]).toEqual([what, expected]);
  });

  it("[TC-PDAUTO-223] the gateway's check leaves every terminal open while the database is away, and ends them once it says no", async () => {
    let lookup: () => Promise<AuthSession | null> = answers(session());
    let lookups = 0;
    const ended: string[] = [];
    const gateway = new PdmuxGateway({
      auth: { session: () => { lookups += 1; return lookup(); } },
      terminalRelay: {
        openConnection: () => crypto.randomUUID(),
        closeConnection: (_id: string, reason: string) => { ended.push(reason); },
        paneCount: () => 0,
      },
    } as unknown as PdmuxServices, { organizationRoles: async () => ["member"] });
    const closes: number[] = [];
    const credentials = credentialsOf(new Headers({ "x-api-key": "pdk_one-login", "user-agent": "not kept" }));
    expect([...credentials.keys()]).toEqual(["x-api-key"]);
    for (const hostId of ["host-1", "host-2"]) {
      gateway.openTerminal({ send: () => 1, close: (code: number) => { closes.push(code); } } as never, {
        hostId, hostLabel: hostId, principal: { ...inOrganization, userName: null, userEmail: null },
        bufferBytes: 1024, credentials, clientAddress: null,
      });
    }
    await gateway.recheckTerminals();
    // Two hosts on one screen are one login.
    expect(lookups).toBe(1);
    lookup = fails(databaseUnavailable());
    for (let pass = 0; pass < 3; pass++) await gateway.recheckTerminals();
    expect([lookups, closes, ended]).toEqual([4, [], []]);
    lookup = answers(null);
    await gateway.recheckTerminals();
    expect(closes).toEqual([ACCESS_ENDED_CLOSE, ACCESS_ENDED_CLOSE]);
    expect(ended).toContain("access-ended");
  });

  it("[TC-PDAUTO-223] a terminal relayed to a desktop follows the same rule", async () => {
    const signedOut = fails(new AppException("AUTH_REQUIRED", "Authentication is required", 401));
    const here = answers({ enabled: true });
    const cases: Array<[string, () => Promise<unknown>, () => Promise<unknown>, number[]]> = [
      ["no database for the session", fails(databaseUnavailable()), here, []],
      ["no database for the host", answers(session()), fails(databaseUnavailable()), []],
      ["all well", answers(session()), here, []],
      ["signed out", signedOut, here, [ACCESS_ENDED_CLOSE]],
      // Not about the person: the browser goes on trying, and is back when the host is.
      ["the host switched off", answers(session()), answers({ enabled: false }), [1008]],
      ["the host gone", answers(session()), fails(new AppException("HOST_NOT_FOUND", "Host not found", 404)), [1008]],
    ];
    for (const [what, requireSession, get, expected] of cases) {
      const router = new DesktopRouter({ pdmux: { auth: { requireSession }, hosts: { get } } } as never, null);
      // The relay to the desktop stays open for as long as the test runs.
      router.request = (() => new Promise(() => undefined)) as never;
      const closes: number[] = [];
      const socket: TerminalSocket = { send: () => 1, close: (code) => { closes.push(code ?? 0); } };
      const target = { session: session(), binding: { hostId: "host-1", key: "host:1" }, request: new Request("http://localhost/terminal/ws") };
      router.openTerminal(socket, target as never, 5);
      await Bun.sleep(30);
      expect([what, closes]).toEqual([what, expected]);
      router.close();
    }
  });
});
