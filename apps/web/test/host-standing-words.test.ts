import { describe, expect, it } from "vitest";
import { hostStandingWords } from "../src/lib/hosts/standing-words.js";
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
