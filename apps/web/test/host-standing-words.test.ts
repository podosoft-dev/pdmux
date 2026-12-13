import { describe, expect, it } from "vitest";
import { hostLinkSentence, hostStandingWords } from "../src/lib/hosts/standing-words.js";
import { hostState, ownerOffline } from "../src/lib/dashboard/map.js";
import en from "../src/lib/i18n/catalogs/app/en.json";
import type { Messages } from "../src/lib/i18n/messages.js";

const t = en as unknown as Messages;
const now = Date.parse("2026-12-12T12:00:00Z");

describe("[TC-PDHOST-043] one word per host state", () => {
  it("says connected, disconnected with an age, never connected and disabled from one function", () => {
    const base = { enabled: true, online: true, lastSeenAt: "2026-12-12T11:59:00Z" };
    expect(hostStandingWords(base, now, t)).toBe(t.hostsPage.connected);
    expect(hostStandingWords({ ...base, online: false, lastSeenAt: "2026-12-12T10:00:00Z" }, now, t)).toMatch(/^disconnected /);
    expect(hostStandingWords({ ...base, online: false, lastSeenAt: null }, now, t)).toBe(t.shellNav.list.neverConnected);
    expect(hostStandingWords({ ...base, enabled: false, online: false }, now, t)).toBe(t.dash.hosts.disabled);
  });
});

describe("[TC-PDHOST-044] a desktop-shared host says how it is reached", () => {
  const base = { enabled: true, online: true, lastSeenAt: "2026-12-12T11:59:00Z" };
  const desktop = (origin: { readOnly: boolean; direct?: boolean; link?: "none" | "ready" | "blocked" }) => ({ ...base, origin: { kind: "desktop" as const, ...origin } });
  const away = { enabled: true, online: false, lastSeenAt: "2026-12-10T10:00:00Z" };

  it("says the ordinary word when its own agent is connected, and when the desktop app is", () => {
    expect(hostStandingWords(desktop({ readOnly: true, direct: true }), now, t)).toBe(t.hostsPage.connected);
    expect(hostStandingWords(desktop({ readOnly: false, direct: false }), now, t)).toBe(t.hostsPage.connected);
  });
  it("says a quiet word, not 'disconnected', when neither reaches it or the link is blocked", () => {
    const waiting = { ...away, origin: { kind: "desktop" as const, readOnly: true, direct: false } };
    expect(hostStandingWords(waiting, now, t)).toBe(t.hostsPage.link.waiting);
    expect(hostStandingWords({ ...waiting, origin: { ...waiting.origin, link: "blocked" as const } }, now, t)).toBe(t.hostsPage.link.blocked);
    expect(hostState(waiting)).toBe("unknown");
  });
  it("keeps a blocked link from hiding a host the app reaches, and a ready link from blaming the app", () => {
    const appBlocked = { ...base, origin: { kind: "desktop" as const, readOnly: false, direct: false, link: "blocked" as const } };
    expect(hostStandingWords(appBlocked, now, t)).toBe(t.hostsPage.connected);
    expect(hostState(appBlocked)).toBe("online");
    expect(hostLinkSentence(appBlocked, t)).toBe(t.hostsPage.link.appBlockedSentence);
    const offline = { ...away, origin: { kind: "desktop" as const, readOnly: true, direct: false, link: "ready" as const } };
    expect(hostStandingWords(offline, now, t)).toMatch(/^disconnected /);
    expect(hostState(offline)).toBe("offline");
    expect(hostLinkSentence(offline, t)).toBe(t.hostsPage.link.offlineSentence);
    expect(hostStandingWords({ ...offline, origin: { ...offline.origin, link: "none" as const } }, now, t)).toBe(t.hostsPage.link.waiting);
  });
  it("leaves an ordinary host and a disabled one alone", () => {
    expect(hostStandingWords({ ...away, origin: { kind: "local", readOnly: false } }, now, t)).toMatch(/^disconnected /);
    expect(hostStandingWords({ ...away, enabled: false, origin: { kind: "desktop", readOnly: true, direct: false } }, now, t)).toBe(t.dash.hosts.disabled);
    expect(hostState({ enabled: true, online: false })).toBe("offline");
  });
  it("has one detail sentence per case and none for an ordinary host", () => {
    expect(hostLinkSentence(desktop({ readOnly: true, direct: true }), t)).toBe(t.hostsPage.link.direct);
    expect(hostLinkSentence(desktop({ readOnly: false, direct: false }), t)).toBe(t.hostsPage.link.app);
    expect(hostLinkSentence(desktop({ readOnly: true, direct: false }), t)).toBe(t.hostsPage.link.away);
    expect(hostLinkSentence(desktop({ readOnly: true, direct: false, link: "blocked" }), t)).toBe(t.hostsPage.link.blockedSentence);
    expect(hostLinkSentence({ origin: { kind: "local", readOnly: false } }, t)).toBeNull();
  });
  it("treats only 'readOnly and not direct' as the owner being offline", () => {
    expect(ownerOffline({ origin: { kind: "desktop", readOnly: true, direct: true } })).toBe(false);
    expect(ownerOffline({ origin: { kind: "desktop", readOnly: true, direct: false } })).toBe(true);
    expect(ownerOffline({ origin: { kind: "desktop", readOnly: false } })).toBe(false);
  });
});
