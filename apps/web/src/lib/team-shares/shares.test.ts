import { ApiError } from "@podosoft/podokit-api-client";
import { describe, expect, it } from "vitest";
import en from "#lib/i18n/catalogs/app/en.json";
import ko from "#lib/i18n/catalogs/app/ko.json";
import {
  canRevoke,
  currentChoice,
  levelChoices,
  myResourceRows,
  nativeSessions,
  needsConfirmation,
  sessionNames,
  shareErrorKey,
  shareResourceText,
  shareRequest,
  type ShareView,
} from "./shares";

const TEAM = "team-1";
const HOST = "11111111-1111-4111-8111-111111111111";
const OTHER_HOST = "22222222-2222-4222-8222-222222222222";
const FLOW = "33333333-3333-4333-8333-333333333333";

function share(partial: Partial<ShareView>): ShareView {
  return {
    id: "44444444-4444-4444-8444-444444444444",
    resourceType: "host",
    hostId: HOST,
    sessionKey: null,
    workflowId: null,
    homeScope: "personal:me",
    teamId: TEAM,
    level: "view",
    grantedBy: "me",
    createdAt: "2026-12-17T00:00:00.000Z",
    label: "build-1",
    teamName: "Design",
    grantedByName: "Me",
    ...partial,
  };
}

const resources = { hosts: [{ id: HOST, label: "build-1" }, { id: OTHER_HOST, label: "build-2" }], workflows: [{ id: FLOW, name: "Nightly" }] };

describe("my resources in a team's Sharing tab", () => {
  it("[TC-PDTEAM-150] lists my hosts, my shared sessions and my workflows with this team's level", () => {
    const mine = [
      share({ id: "a", level: "operate" }),
      share({ id: "b", resourceType: "session", sessionKey: "s-1", level: "view" }),
      share({ id: "c", resourceType: "workflow", hostId: null, workflowId: FLOW, label: "Nightly", level: "run" }),
      // Another team's share of the second host is not this team's level.
      share({ id: "d", hostId: OTHER_HOST, teamId: "team-2", level: "operate" }),
    ];
    const rows = myResourceRows(resources, mine, TEAM);
    expect(rows.map((row) => [row.key, row.name, currentChoice(row)])).toEqual([
      [`host:${HOST}`, "build-1", "operate"],
      [`host:${OTHER_HOST}`, "build-2", "none"],
      [`session:${HOST}:s-1`, "build-1", "view"],
      [`workflow:${FLOW}`, "Nightly", "run"],
    ]);
  });

  it("[TC-PDTEAM-150] offers view or operate for a host or a session, view or run for a workflow", () => {
    expect(levelChoices("host")).toEqual(["none", "view", "operate"]);
    expect(levelChoices("session")).toEqual(["none", "view", "operate"]);
    expect(levelChoices("workflow")).toEqual(["none", "view", "run"]);
  });
  it("[TC-PDTEAM-150] [TC-PDTEAM-160] offers the native sessions running on my own hosts, unshared, and asks before sharing one at operate", () => {
    const SESSION = "55555555-5555-4555-8555-555555555555";
    const hosts = [
      { id: HOST, label: "build-1", sessions: [{ name: "w1", backend: "native", sessionId: SESSION }, { name: "old", backend: "tmux" }] },
      { id: "66666666-6666-4666-8666-666666666666", label: "org-host", sessions: [{ name: "w2", backend: "native", sessionId: "77777777-7777-4777-8777-777777777777" }] },
    ];
    const running = nativeSessions(hosts, resources);
    // tmux sessions and sessions on a host that is not mine are not offered.
    expect(running).toEqual([{ hostId: HOST, sessionKey: SESSION, name: "build-1 · w1" }]);
    const rows = myResourceRows(resources, [], TEAM, running);
    const row = rows.find((candidate) => candidate.resourceType === "session");
    expect(row).toMatchObject({ key: `session:${HOST}:${SESSION}`, share: null });
    if (!row) throw new Error("no session row");
    expect(currentChoice(row)).toBe("none");
    expect(needsConfirmation("session", "operate")).toBe(true);
    expect(shareRequest(row, TEAM, "operate", true)).toEqual({ method: "post", path: "/shares", body: { resourceType: "session", hostId: HOST, sessionKey: SESSION, teamId: TEAM, level: "operate", confirmOperate: true } });
    // Shared already and running: one row, with its share.
    const shared = share({ resourceType: "session", sessionKey: SESSION, level: "view" });
    expect(myResourceRows(resources, [shared], TEAM, running).filter((candidate) => candidate.resourceType === "session")).toHaveLength(1);
  });
});

describe("saving a level", () => {
  const [host, , session, flow] = myResourceRows(
    resources,
    [share({ id: "s", resourceType: "session", sessionKey: "s-1" }), share({ id: "w", resourceType: "workflow", hostId: null, workflowId: FLOW })],
    TEAM,
  );

  it("[TC-PDTEAM-151] creates a share, changes its level, and stops sharing it", () => {
    expect(shareRequest(host!, TEAM, "view")).toEqual({ method: "post", path: "/shares", body: { resourceType: "host", hostId: HOST, teamId: TEAM, level: "view" } });
    expect(shareRequest(flow!, TEAM, "run")).toEqual({ method: "patch", path: "/shares/w", body: { level: "run" } });
    expect(shareRequest(flow!, TEAM, "none")).toEqual({ method: "del", path: "/shares/w" });
    // The saved level and "not shared" for something not shared send nothing.
    expect(shareRequest(flow!, TEAM, "view")).toBeNull();
    expect(shareRequest(host!, TEAM, "none")).toBeNull();
  });

  it("[TC-PDTEAM-159] [TC-PDTEAM-160] asks before operate on a host or a session, and sends the answer", () => {
    expect(needsConfirmation("host", "operate")).toBe(true);
    expect(needsConfirmation("session", "operate")).toBe(true);
    expect(shareRequest(host!, TEAM, "operate", true)).toEqual({
      method: "post",
      path: "/shares",
      body: { resourceType: "host", hostId: HOST, teamId: TEAM, level: "operate", confirmOperate: true },
    });
    expect(shareRequest(session!, TEAM, "operate", true)).toEqual({ method: "patch", path: "/shares/s", body: { level: "operate", confirmOperate: true } });
  });

  it("[TC-PDTEAM-162] does not ask for view, not shared, or a workflow's run", () => {
    expect(needsConfirmation("host", "view")).toBe(false);
    expect(needsConfirmation("session", "none")).toBe(false);
    expect(needsConfirmation("workflow", "run")).toBe(false);
    expect(shareRequest(flow!, TEAM, "run")).not.toHaveProperty("body.confirmOperate");
  });

  it("[TC-PDTEAM-164] never claims a confirmation the person did not give", () => {
    expect(shareRequest(host!, TEAM, "operate")).toMatchObject({ body: { confirmOperate: false } });
  });
});

describe("who may stop a share", () => {
  it("[TC-PDTEAM-152] its owner, or a manager of the team; another member may not", () => {
    expect(canRevoke(share({ grantedBy: "me" }), "me", false)).toBe(true);
    expect(canRevoke(share({ grantedBy: "them" }), "me", true)).toBe(true);
    expect(canRevoke(share({ grantedBy: "them" }), "me", false)).toBe(false);
  });
});

describe("refusals", () => {
  it("[TC-PDTEAM-158] names each refusal by its code, in English and Korean, with no code on screen", () => {
    const codes = ["SHARE_CONFIRMATION_REQUIRED", "SHARE_OWNER_ONLY", "SHARE_LEVEL_TOO_LOW", "TERMINAL_VIEW_UNSUPPORTED", "VALIDATION_ERROR", "SOMETHING_ELSE"];
    const keys = codes.map((code) => shareErrorKey(new ApiError(code, "server words", 400)));
    expect(keys).toEqual(["confirmationRequired", "ownerOnly", "levelTooLow", "viewUnsupported", "invalid", "failed"]);
    expect(shareErrorKey(new TypeError("fetch failed"))).toBe("failed");
    for (const catalog of [en, ko]) {
      for (const key of keys) {
        const text = catalog.teamShares.errors[key];
        expect(text, key).toBeTruthy();
        expect(text).not.toMatch(/[A-Z]+_[A-Z_]+/);
      }
    }
    expect(Object.keys(ko.teamShares).sort()).toEqual(Object.keys(en.teamShares).sort());
  });
  it("[TC-PDTEAM-158] names a shared session by its name, else by a short id, never the whole id", () => {
    const hosts = [{ id: "h1", label: "build-box", sessions: [{ name: "deploy", backend: "native", sessionId: "a4c58e63-8aa6-4e2b-aa17-4c9eac78c52c" }, { name: "old", backend: "tmux" }] }];
    const names = sessionNames(hosts, [
      { hostId: "h2", sessionKey: "s-far", name: "watch" },
      { hostId: "h1", sessionKey: "a4c58e63-8aa6-4e2b-aa17-4c9eac78c52c", name: "stale" },
      { hostId: "h2", sessionKey: "s-none" },
    ]);
    const fallback = (id: string): string => `Session ${id}`;
    const session = (hostId: string, sessionKey: string) => ({ resourceType: "session" as const, hostId, sessionKey, label: "build-box" });
    expect(shareResourceText(session("h1", "a4c58e63-8aa6-4e2b-aa17-4c9eac78c52c"), names, fallback)).toEqual({ name: "deploy", detail: "build-box" });
    expect(shareResourceText(session("h2", "s-far"), names, fallback)).toEqual({ name: "watch", detail: "build-box" });
    expect(shareResourceText(session("h9", "0123456789abcdef"), names, fallback)).toEqual({ name: "Session 01234567", detail: "build-box" });
    expect(shareResourceText({ resourceType: "host", hostId: "h1", sessionKey: null, label: "build-box" }, names, fallback)).toEqual({ name: "build-box", detail: null });
    expect(en.teamShares.list.session).toContain("{id}");
    expect(ko.teamShares.list.session).toContain("{id}");
  });
});
