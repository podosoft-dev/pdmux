import { describe, expect, it } from "vitest";
import { loadMessages } from "#lib/i18n/messages.js";
import { changeEnd, endChoices } from "./history-ends";
import { at, HOST_A, HOST_B, session } from "./testing";
import type { HistoryFilters } from "./types";

const current = session("build");
const old = session("build", { ended: true, endedAt: at(0) });
const other = session("build", { hostId: HOST_B });
const removed = session("gone", { hostId: null, hostLabel: null, sessionKey: null, backend: null, ended: true });
const sessions = [current, old, other, removed];

describe("note history filters", () => {
  it("[TC-PDCOORD-217] combines filters, dropping only a session excluded by its new host", () => {
    const initial: HistoryFilters = { q: "deploy", read: "unread", toHost: HOST_B, toSession: other.key };
    const sent = changeEnd(initial, "fromSession", old.key, sessions);
    expect(sent).toEqual({ ...initial, fromSession: old.key });
    const scoped = changeEnd(sent, "fromHost", HOST_A, sessions);
    expect(scoped).toEqual({ ...sent, fromHost: HOST_A });
    expect(changeEnd(scoped, "fromHost", undefined, sessions)).toEqual(sent);
    expect(changeEnd(scoped, "fromHost", HOST_B, sessions)).toEqual({ ...initial, fromHost: HOST_B });
    expect(changeEnd(scoped, "toHost", HOST_A, sessions)).toEqual({
      q: "deploy", read: "unread", fromSession: old.key, fromHost: HOST_A, toHost: HOST_A,
    });
    expect(changeEnd(sent, "fromSession", undefined, sessions)).toEqual(initial);
  });

  for (const locale of ["ko", "en"] as const) {
    it(`[TC-PDCOORD-220] distinguishes namesakes and sessions with reused numbers in ${locale}`, async () => {
      const words = (await loadMessages(locale)).notes;
      const all = endChoices([...sessions, current], undefined, words.endedSession, String);
      expect(all.hosts.map((host) => host.value).sort()).toEqual([HOST_A, HOST_B]);
      expect(new Set(all.hosts.map((host) => host.label)).size).toBe(2);
      expect(all.sessions).toHaveLength(4);
      expect(new Set(all.sessions.map((item) => item.label)).size).toBe(4);
      expect(all.sessions.find((item) => item.value === old.key)?.label).toContain(words.endedSession);
      const scoped = endChoices(sessions, HOST_A, words.endedSession, String);
      expect(scoped.hosts).toEqual(all.hosts);
      expect(scoped.sessions.map((item) => item.value).sort()).toEqual([current.key, old.key].sort());
      expect(Object.values(words.ends).every((label) => /\p{Script=Hangul}/u.test(label) === (locale === "ko"))).toBe(true);
    });
  }
});
