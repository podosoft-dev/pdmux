import { afterEach, describe, expect, it, jest } from "bun:test";
import type { ShareLevel } from "@pdmux/protocol/shares";
import { AppException } from "@podosoft/podokit-contracts";
import type { AuthSession } from "../auth/auth.service";
import { Shutdown } from "../core/shutdown";
import { AccessService, type ShareTarget } from "../fleet/access";
import { ACCESS_RECHECK_MS } from "../terminal/access-watch";
import { fleetEventResponse, fleetTeamReach, type FleetEventDependencies } from "./fleet-events";

/** The fleet stream of a person who reaches hosts through team shares, over the real access decision and fake rows. */

const SHARED = "00000000-0000-4000-8000-0000000000a1";
/** The owner's other host, never shared. */
const UNSHARED = "00000000-0000-4000-8000-0000000000a2";
const S1 = "00000000-0000-4000-8000-0000000000b1";
const HOSTS_CHANGED = 'data: {"type":"hosts.changed"}\n\n';

interface Share { target: ShareTarget; teamId: string; level: ShareLevel }
type State = ReturnType<typeof world>["state"];

const person = (id: string): AuthSession => ({ user: { id, name: id, email: `${id}@example.com`, role: "user" }, session: {} }) as unknown as AuthSession;
/** The viewer with an organization active, and the same with a personal API key behind the request. */
const inOrg = (): AuthSession => ({ ...person("viewer"), session: { activeOrganizationId: "org-1" } }) as unknown as AuthSession;
const keyInOrg = (): AuthSession => ({ ...inOrg(), apiKey: { keyId: "viewer-key", tier: "admin" } }) as unknown as AuthSession;
const WORKFLOWS_CHANGED = 'data: {"type":"workflows.changed"}\n\n';
const hostShare = (level: ShareLevel, teamId = "t1"): Share => ({ target: { resourceType: "host", hostId: SHARED }, teamId, level });
const sessionShare = (level: ShareLevel): Share => ({ target: { resourceType: "session", hostId: SHARED, sessionKey: S1 }, teamId: "t1", level });
/** Lets every promise the fake clock's callbacks started settle; the clock itself stays where it is. */
const drain = async (): Promise<void> => { for (let index = 0; index < 300; index += 1) await Promise.resolve(); };

function world(shares: Share[]) {
  const state = {
    shares,
    teams: { owner: ["t1", "t2"], viewer: ["t1"] } as Record<string, string[]>,
    enabled: true,
    hostScope: "personal:owner",
    /** The login behind the stream now; a throw is a refusal. */
    login: (): AuthSession => person("viewer"),
  };
  const access = new AccessService({
    hostScope: async (id) => (id === SHARED || id === UNSHARED ? state.hostScope : null),
    workflowScope: async () => null,
    // The host reports every session these tests share.
    reportsSession: async () => true,
    sharesOf: async (target) => state.shares
      .filter((row) => JSON.stringify(row.target) === JSON.stringify(target))
      .map((row) => ({ ...row, homeScope: "personal:owner", ownerTeamMemberId: `tm-owner-${row.teamId}` })),
    // PodoKit's `teamMember.id` of each membership: a share holds while its owner keeps the one it was made from.
    teamMemberIds: async (userId) => new Map((state.teams[userId] ?? []).map((teamId) => [teamId, `tm-${userId}-${teamId}`])),
    memberships: () => ({ teams: async (userId: string) => (state.teams[userId] ?? []).map((teamId) => ({ teamId, name: teamId, organizationId: "org-1", manager: false })) }),
    enabled: async () => state.enabled,
  });
  // Wider than what `sharedHostCandidates` reads (host shares only): a session share's host is a candidate
  // too, so that the access decision itself is what keeps it off the stream.
  const candidates = async (userId: string): Promise<string[]> => state.shares.flatMap((row) =>
    row.target.resourceType !== "workflow" && (state.teams[userId] ?? []).includes(row.teamId) ? [row.target.hostId] : []);
  const listeners = new Set<(event: unknown) => void>();
  const dependencies: FleetEventDependencies = {
    shutdown: new Shutdown(),
    auth: { guard: async (): Promise<void> => {}, requireSession: async (): Promise<AuthSession> => state.login() },
    hosts: { listIds: async (scope: string): Promise<string[]> => (scope === "personal:viewer" ? ["mine"] : scope === "org-1" ? ["org-box"] : []) },
    events: {
      subscribe: async (listener: (event: unknown) => void): Promise<() => void> => {
        listeners.add(listener);
        return (): void => { listeners.delete(listener); };
      },
      onInterruption: (): (() => void) => () => undefined,
    },
    team: fleetTeamReach(access, candidates),
  };
  const publish = (event: unknown): void => { for (const listener of listeners) listener(event); };
  return { state, dependencies, publish };
}

/** Opens the stream and keeps one read pending: `latest()` is what arrived, "closed" at its end, null while quiet. */
async function open(dependencies: FleetEventDependencies) {
  const abort = new AbortController();
  const response = await fleetEventResponse(new Request("http://localhost/fleet/events", { signal: abort.signal }), dependencies);
  const reader = response.body!.getReader();
  const decode = new TextDecoder();
  const seen: string[] = [];
  let ended = false;
  void (async (): Promise<void> => {
    for (;;) {
      const next = await reader.read().catch(() => ({ done: true as const, value: undefined }));
      if (next.done) { ended = true; return; }
      seen.push(decode.decode(next.value));
    }
  })();
  await drain();
  expect(seen.shift()).toContain('"ready"');
  return {
    /** What arrived since the last call, but the heartbeat: the fake clock passes five seconds in some cases. */
    take: (): string[] => seen.splice(0).filter((line) => !line.includes('"heartbeat"')),
    ended: (): boolean => ended,
    close: async (): Promise<void> => { abort.abort(); await reader.cancel().catch(() => undefined); },
  };
}

afterEach(() => { jest.useRealTimers(); });

describe("a shared host on the fleet stream", () => {
  it("[TC-PDTEAM-106] a notice of a whole shared host is told; right after the share is taken back the next one is not", async () => {
    const { state, dependencies, publish } = world([hostShare("view")]);
    const stream = await open(dependencies);
    try {
      await Bun.sleep(20);
      publish({ type: "host.heartbeat", hostId: SHARED });
      await Bun.sleep(350);
      expect(stream.take()).toEqual([HOSTS_CHANGED]);
      // No check has run since: the notice itself is read again before it is told.
      state.shares = [];
      publish({ type: "host.heartbeat", hostId: SHARED });
      await Bun.sleep(350);
      expect(stream.take()).toEqual([]);
    } finally { await stream.close(); }
  });

  it("[TC-PDTEAM-084] one shared session brings nothing of its host to the stream: no host notice, no metrics, no other session", async () => {
    const { dependencies, publish } = world([sessionShare("operate")]);
    const stream = await open(dependencies);
    try {
      await Bun.sleep(20);
      publish({ type: "host.heartbeat", hostId: SHARED });
      publish({ type: "host.update", hostId: SHARED });
      publish({ type: "host.automation-changed", hostId: SHARED });
      publish({ type: "host.update", hostId: SHARED, scopeId: "personal:owner" });
      publish({ type: "host.heartbeat", hostId: UNSHARED });
      await Bun.sleep(350);
      expect(stream.take()).toEqual([]);
      // The stream still tells the person's own hosts: the silence above is the share's.
      publish({ type: "host.heartbeat", hostId: "mine" });
      await Bun.sleep(350);
      expect(stream.take()).toEqual([HOSTS_CHANGED]);
    } finally { await stream.close(); }
  });

  it("[TC-PDTEAM-107] a person who still has the host through another team keeps hearing it", async () => {
    const { state, dependencies, publish } = world([hostShare("operate", "t1"), hostShare("view", "t2")]);
    state.teams.viewer = ["t1", "t2"];
    jest.useFakeTimers();
    const stream = await open(dependencies);
    try {
      state.shares = [hostShare("view", "t2")];
      jest.advanceTimersByTime(ACCESS_RECHECK_MS + 250);
      await drain();
      expect(stream.take()).toEqual([]);
      publish({ type: "host.heartbeat", hostId: SHARED });
      jest.advanceTimersByTime(250);
      await drain();
      expect(stream.take()).toEqual([HOSTS_CHANGED]);
      expect(stream.ended()).toBe(false);
    } finally { await stream.close(); }
  });
});

describe("the fleet stream when a share's access ends, on a fake clock and with no event at all", () => {
  const lost: [string, (state: State) => void][] = [
    ["the share is taken back", (state) => { state.shares = []; }],
    ["the person leaves the team", (state) => { state.teams.viewer = []; }],
    ["the person leaves the organization (and with it its teams)", (state) => { state.teams.viewer = []; }],
    ["the team is deleted", (state) => { state.teams = { owner: ["t2"], viewer: [] }; }],
    ["the host moves to another scope", (state) => { state.hostScope = "org-1"; }],
    ["[TC-PDTEAM-031] the owner leaves the team the host was shared to", (state) => { state.teams.owner = ["t2"]; }],
  ];

  /** One hosts.changed within one interval, then nothing of that host, after the trigger named `name`. */
  async function dropsWithinOneInterval(name: string): Promise<void> {
    const end = lost.find(([trigger]) => trigger === name)?.[1];
    if (!end) throw new Error(`No trigger ${name}`);
    const { state, dependencies, publish } = world([hostShare("operate")]);
    jest.useFakeTimers();
    const stream = await open(dependencies);
    try {
      end(state);
      jest.advanceTimersByTime(ACCESS_RECHECK_MS - 1);
      await drain();
      expect(stream.take()).toEqual([]);
      // The check, then the next flush: the screen drops the host.
      jest.advanceTimersByTime(1);
      await drain();
      jest.advanceTimersByTime(250);
      await drain();
      expect(stream.take()).toEqual([HOSTS_CHANGED]);
      expect(ACCESS_RECHECK_MS + 250).toBeLessThanOrEqual(5_000);
      publish({ type: "host.heartbeat", hostId: SHARED });
      jest.advanceTimersByTime(ACCESS_RECHECK_MS);
      await drain();
      expect(stream.take()).toEqual([]);
    } finally { await stream.close(); }
  }

  it("[TC-PDTEAM-104][TC-PDTEAM-105][TC-PDTEAM-097] the share is taken back: one hosts.changed within one interval, then nothing of that host", () => dropsWithinOneInterval("the share is taken back"));
  it("[TC-PDTEAM-104][TC-PDTEAM-105][TC-PDTEAM-098] the person leaves the team: one hosts.changed within one interval, then nothing of that host", () => dropsWithinOneInterval("the person leaves the team"));
  it("[TC-PDTEAM-104][TC-PDTEAM-105][TC-PDTEAM-099] the person leaves the organization (and with it its teams): one hosts.changed within one interval, then nothing of that host", () => dropsWithinOneInterval("the person leaves the organization (and with it its teams)"));
  it("[TC-PDTEAM-104][TC-PDTEAM-105][TC-PDTEAM-100] the team is deleted: one hosts.changed within one interval, then nothing of that host", () => dropsWithinOneInterval("the team is deleted"));
  it("[TC-PDTEAM-104][TC-PDTEAM-105][TC-PDTEAM-103] the host moves to another scope: one hosts.changed within one interval, then nothing of that host", () => dropsWithinOneInterval("the host moves to another scope"));
  it.each(lost.filter(([name]) => name.startsWith("[TC-PDTEAM-031]")))("[TC-PDTEAM-104][TC-PDTEAM-105] %s: one hosts.changed within one interval, then nothing of that host", (name) => dropsWithinOneInterval(name));

  const gone: [string, (state: State) => void][] = [
    ["the person signs out", (state) => { state.login = () => { throw new AppException("UNAUTHORIZED", "Signed out", 401); }; }],
    ["the person is banned", (state) => { state.login = () => { throw new AppException("UNAUTHORIZED", "Banned", 401); }; }],
  ];

  /** The stream ends within one interval, after the trigger named `name`. */
  async function endsWithinOneInterval(name: string): Promise<void> {
    const end = gone.find(([trigger]) => trigger === name)?.[1];
    if (!end) throw new Error(`No trigger ${name}`);
    const { state, dependencies } = world([hostShare("operate")]);
    jest.useFakeTimers();
    const stream = await open(dependencies);
    try {
      end(state);
      jest.advanceTimersByTime(ACCESS_RECHECK_MS - 1);
      await drain();
      expect(stream.ended()).toBe(false);
      jest.advanceTimersByTime(1);
      await drain();
      expect(stream.ended()).toBe(true);
    } finally { await stream.close(); }
  }

  it("[TC-PDTEAM-104][TC-PDTEAM-105][TC-PDTEAM-101] the person signs out: the stream ends within one interval", () => endsWithinOneInterval("the person signs out"));
  it("[TC-PDTEAM-104][TC-PDTEAM-105][TC-PDTEAM-102] the person is banned: the stream ends within one interval", () => endsWithinOneInterval("the person is banned"));
});

describe("my personal hosts on the fleet stream while an organization is active", () => {
  it("[TC-PDTEAM-134] the stream tells my personal hosts and workflows as the lists show them, and right after the switch goes off it does not", async () => {
    const { state, dependencies, publish } = world([]);
    state.login = inOrg;
    const stream = await open(dependencies);
    try {
      await Bun.sleep(20);
      publish({ type: "host.heartbeat", hostId: "mine" });
      await Bun.sleep(350);
      expect(stream.take()).toEqual([HOSTS_CHANGED]);
      // A notice naming the personal scope (a host deleted or moved away is no longer listed).
      publish({ type: "host.removed", hostId: "gone", scopeId: "personal:viewer" });
      await Bun.sleep(350);
      expect(stream.take()).toEqual([HOSTS_CHANGED]);
      publish({ type: "workflows.changed", scopeId: "personal:viewer" });
      await Bun.sleep(350);
      expect(stream.take()).toEqual([WORKFLOWS_CHANGED]);
      publish({ type: "host.heartbeat", hostId: "org-box" });
      await Bun.sleep(350);
      expect(stream.take()).toEqual([HOSTS_CHANGED]);
      // No check has run since: the switch is read again when the notice is sent.
      state.enabled = false;
      publish({ type: "host.heartbeat", hostId: "mine" });
      publish({ type: "host.update", hostId: "gone", scopeId: "personal:viewer" });
      publish({ type: "workflows.changed", scopeId: "personal:viewer" });
      await Bun.sleep(350);
      expect(stream.take()).toEqual([]);
    } finally { await stream.close(); }
  });

  const onlyTheOrganization: [string, (state: State) => void][] = [
    ["a stream opened with a key", (state) => { state.login = keyInOrg; }],
    ["a stream with the switch off", (state) => { state.login = inOrg; state.enabled = false; }],
  ];

  it.each(onlyTheOrganization)("[TC-PDTEAM-134] %s hears the active organization's hosts only, as before", async (_name, set) => {
    const { state, dependencies, publish } = world([]);
    set(state);
    const stream = await open(dependencies);
    try {
      await Bun.sleep(20);
      publish({ type: "host.heartbeat", hostId: "mine" });
      publish({ type: "host.update", hostId: "gone", scopeId: "personal:viewer" });
      publish({ type: "workflows.changed", scopeId: "personal:viewer" });
      await Bun.sleep(350);
      expect(stream.take()).toEqual([]);
      publish({ type: "host.heartbeat", hostId: "org-box" });
      await Bun.sleep(350);
      expect(stream.take()).toEqual([HOSTS_CHANGED]);
    } finally { await stream.close(); }
  });

  it("[TC-PDTEAM-134] the switch going off with no event at all: one hosts.changed within one interval, so the screen drops my personal hosts", async () => {
    const { state, dependencies } = world([]);
    state.login = inOrg;
    jest.useFakeTimers();
    const stream = await open(dependencies);
    try {
      state.enabled = false;
      jest.advanceTimersByTime(ACCESS_RECHECK_MS);
      await drain();
      jest.advanceTimersByTime(250);
      await drain();
      expect(stream.take()).toEqual([HOSTS_CHANGED]);
      jest.advanceTimersByTime(ACCESS_RECHECK_MS + 250);
      await drain();
      expect(stream.take()).toEqual([]);
    } finally { await stream.close(); }
  });
});
