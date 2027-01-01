import { describe, expect, it } from "vitest";

import { desktopDataStale, type DesktopStatusView } from "../src/lib/desktop";

const on: DesktopStatusView = { local: true, connected: true, user: { id: "u1", name: "", email: "" }, scopeId: "s1", serverUrl: "https://server.example.test", error: null };
const away: DesktopStatusView = { ...on, error: "DESKTOP_SERVER_UNAVAILABLE" };

/** The reads a menu asks for while the status goes through `steps`. */
const reads = (steps: DesktopStatusView[]): boolean[] => steps.slice(1).map((next, i) => desktopDataStale(steps[i]!, next));

describe("when the desktop app reads its page data again", () => {
  it("[TC-PDHOST-156] once when the server is back, and never while it is away", () => {
    expect(reads([on, away, away, { ...away, error: "DESKTOP_SYNC_FAILED" }, away, on, on])).toEqual([false, false, false, false, true, false]);
    // The page itself was opened while the server was away.
    expect(reads([away, on, on])).toEqual([true, false]);
  });

  it("[TC-PDHOST-156] and as before when the connection is another one", () => {
    expect(reads([on, { ...on }])).toEqual([false]);
    for (const next of [{ ...on, connected: false, user: null }, { ...on, scopeId: "s2" }, { ...on, serverUrl: "https://other.example.test" }, { ...on, user: { id: "u2", name: "", email: "" } }]) {
      expect(reads([on, next])).toEqual([true]);
    }
  });

  it("[TC-PDDESKTOP-079] when the app signs in or out, whatever else stayed, and not for an older API", () => {
    const signed: DesktopStatusView = { ...away, connected: false, user: null, signedIn: true };
    expect(reads([signed, { ...signed, signedIn: false }])).toEqual([true]);
    expect(reads([signed, { ...signed }])).toEqual([false]);
    expect(reads([{ local: true }, { local: true }])).toEqual([false]);
  });
});
