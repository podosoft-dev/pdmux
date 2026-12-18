import { describe, expect, it } from "vitest";
import { ALL_ORIGINS, matchesOrigin, mayManage, mayOperate, originCounts, paneViewOnly, sharedSessionHosts, sharedSessionLabel, shareMark, sharingOf, sharingTabHref, shortTeamName, shownOriginFilters, teamsOf, type Sharing } from "./list-origin.js";

const red = { teamId: "t-red", teamName: "Red", level: "view" as const };
const blue = { teamId: "t-blue", teamName: "Blue", level: "operate" as const };
const mine = sharingOf({ sharing: { origin: "personal" } });
const mineShared = sharingOf({ sharing: { origin: "personal", sharedWith: [red, blue] } });
const org = sharingOf({ sharing: { origin: "organization" } });
const fromRed = sharingOf({ sharing: { origin: "team", share: red } });
const fromBlue = sharingOf({ sharing: { origin: "team", share: blue } });
const list: (Sharing | null)[] = [mine, mineShared, org, fromRed, fromBlue];
/** An entry as some other client or an older API shapes it. */
const raw = (entry: object): { sharing?: unknown } => entry as { sharing?: unknown };

describe("list origin", () => {
  it("[TC-PDTEAM-144] reads nothing from a list with sharing off or from the desktop app's origin object", () => {
    expect(sharingOf({})).toBeNull();
    // The desktop app's own `origin` object, and the flat fields of an API before `sharing`, are not team sharing.
    expect(sharingOf(raw({ origin: { kind: "desktop", readOnly: true } }))).toBeNull();
    expect(sharingOf(raw({ origin: "team", share: red }))).toBeNull();
    expect(sharingOf({ sharing: { origin: "team" } })).toBeNull();
    expect(sharingOf({ sharing: "team" })).toBeNull();
    expect(shownOriginFilters([null, null], ALL_ORIGINS)).toEqual([]);
    expect(shareMark(null)).toBeNull();
    expect(mayOperate(null)).toBe(true);
  });

  it("[TC-PDTEAM-135] all, mine, organization and team each keep only their entries, and team narrows to one team", () => {
    const pick = (kind: "all" | "mine" | "organization" | "team", teamId: string | null = null) => list.filter((entry) => matchesOrigin(entry, { kind, teamId }));
    expect(pick("all")).toHaveLength(5);
    expect(pick("mine")).toEqual([mine, mineShared]);
    expect(pick("organization")).toEqual([org]);
    expect(pick("team")).toEqual([fromRed, fromBlue]);
    expect(pick("team", "t-blue")).toEqual([fromBlue]);
    expect(originCounts(list)).toEqual({ all: 5, mine: 2, organization: 1, team: 2 });
    expect(teamsOf(list).map((team) => team.teamId)).toEqual(["t-red", "t-blue"]);
    expect(shownOriginFilters(list, ALL_ORIGINS)).toEqual(["all", "mine", "organization", "team"]);
  });

  it("[TC-PDTEAM-143] a person in no team gets no team filter, and only their own entries get no filter at all", () => {
    expect(shownOriginFilters([mine, mine], ALL_ORIGINS)).toEqual([]);
    expect(shownOriginFilters([mine, org], ALL_ORIGINS)).toEqual(["all", "mine", "organization"]);
  });

  it("[TC-PDTEAM-136] a team entry shows its team and level, mine shows a shared mark only when shared, the organization's nothing", () => {
    expect(shareMark(fromRed)).toEqual({ kind: "team", teamId: "t-red", teamName: "Red", level: "view" });
    expect(shareMark(mineShared)).toEqual({ kind: "shared", teamId: "t-red", teams: [red, blue] });
    expect(shareMark(mine)).toBeNull();
    expect(shareMark(org)).toBeNull();
  });

  it("[TC-PDTEAM-154] a share mark leads to that team's sharing tab", () => {
    expect(sharingTabHref("t red/1")).toBe("/teams/t%20red%2F1?tab=sharing");
  });

  it("[TC-PDTEAM-137] only a team entry at view loses the operating actions", () => {
    expect(mayOperate(fromRed)).toBe(false);
    expect(mayOperate(fromBlue)).toBe(true);
    expect(mayOperate(mine)).toBe(true);
    expect(mayOperate(org)).toBe(true);
  });

  it("[TC-PDTEAM-134] [TC-PDTEAM-137] mine are mine to manage with an organization active, the organization's by role, a team's never", () => {
    expect(mayManage(mine, false)).toBe(true);
    expect(mayManage(org, false)).toBe(false);
    expect(mayManage(org, true)).toBe(true);
    expect(mayManage(fromBlue, true)).toBe(false);
    expect(mayManage(null, true)).toBe(true);
    expect(mayManage(null, false)).toBe(false);
  });

  it("[TC-PDTEAM-142] a long or emoji team name is cut by code point, never inside an emoji", () => {
    expect(shortTeamName("Short")).toBe("Short");
    const emoji = "🚀".repeat(30);
    const cut = shortTeamName(emoji);
    expect([...cut]).toHaveLength(25);
    expect(cut.endsWith("…")).toBe(true);
    expect(cut.slice(0, -1)).toBe("🚀".repeat(24));
    expect(shortTeamName("ab🚀cd", 3)).toBe("ab🚀…");
  });

  it("[TC-PDTEAM-137] a pane is view only on a host shared at view, or on its own session shared at view when the host is not listed", () => {
    const session = { hostId: "h-unlisted", sessionKey: "s-1", share: red };
    const operate = { hostId: "h-unlisted", sessionKey: "s-2", share: blue };
    expect(paneViewOnly({ sharing: { origin: "team", share: red } }, [], { hostId: "h" })).toBe(true);
    expect(paneViewOnly({ sharing: { origin: "team", share: blue } }, [], { hostId: "h" })).toBe(false);
    expect(paneViewOnly({ sharing: { origin: "personal", sharedWith: [red] } }, [], { hostId: "h" })).toBe(false);
    // Sharing off: a listed host carries nothing, an unlisted one matches no shared session.
    expect(paneViewOnly({}, [], { hostId: "h" })).toBe(false);
    expect(paneViewOnly(undefined, [], { hostId: "h-unlisted", sessionId: "s-1" })).toBe(false);
    expect(paneViewOnly(undefined, [session, operate], { hostId: "h-unlisted", sessionId: "s-1" })).toBe(true);
    expect(paneViewOnly(undefined, [session, operate], { hostId: "h-unlisted", sessionId: "s-2" })).toBe(false);
    expect(paneViewOnly(undefined, [session], { hostId: "h-unlisted" })).toBe(false);
  });

  it("[TC-PDTEAM-180] the session's share decides its pane: host at view, one session at operate", () => {
    // `GET /shares/sessions` lists a session on a host I reach whole when it is shared higher than the host.
    const hostAtView = { sharing: { origin: "team", share: red } };
    const operateSession = { hostId: "h", sessionKey: "s-op", share: blue };
    expect(paneViewOnly(hostAtView, [operateSession], { hostId: "h", sessionId: "s-op" })).toBe(false);
    expect(paneViewOnly(hostAtView, [operateSession], { hostId: "h", sessionId: "s-other" })).toBe(true);
    expect(paneViewOnly(hostAtView, [operateSession], { hostId: "h" })).toBe(true);
    // The same session key on another host is not this pane's session.
    expect(paneViewOnly(hostAtView, [{ ...operateSession, hostId: "h-2" }], { hostId: "h", sessionId: "s-op" })).toBe(true);
    // Hosts listed whole leave the session's own entry out of the grid's extra hosts: the list draws the host.
    expect(sharedSessionHosts([{ ...operateSession, hostLabel: "h", name: "op" }], new Set(["h"]))).toEqual([]);
  });

  it("[TC-PDTEAM-139] a session shared on its own is named by its name, else by the first 8 of its id", () => {
    const fallback = (id: string): string => `Shared session ${id}`;
    expect(sharedSessionLabel({ sessionKey: "0123456789abcdef", name: "deploy-watch" }, fallback)).toBe("deploy-watch");
    expect(sharedSessionLabel({ sessionKey: "0123456789abcdef" }, fallback)).toBe("Shared session 01234567");
  });
  it("[TC-PDTEAM-137] gives the terminal grid the hosts reached only through a shared session, by name", () => {
    const share = { teamId: "t1", teamName: "Red", level: "view" as const };
    const sessions = [
      { hostId: "h-far", hostLabel: "build-box", sessionKey: "s-1", name: "deploy", share },
      { hostId: "h-far", hostLabel: "build-box", sessionKey: "s-2", share },
      { hostId: "h-mine", hostLabel: "my-box", sessionKey: "s-3", name: "logs", share },
    ];
    const grid = sharedSessionHosts(sessions, new Set(["h-mine"]));
    expect(grid).toHaveLength(1);
    expect(grid[0]).toMatchObject({ id: "h-far", name: "build-box", online: true, nativeSessions: true });
    expect(grid[0]?.sessions).toEqual([
      { name: "deploy", backend: "native", sessionId: "s-1" },
      { name: "s-2", backend: "native", sessionId: "s-2" },
    ]);
    expect(sharedSessionHosts([], new Set())).toEqual([]);
  });
});
