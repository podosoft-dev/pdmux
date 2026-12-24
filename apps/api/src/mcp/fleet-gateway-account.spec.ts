import { describe, expect, it, mock } from "bun:test";
import "reflect-metadata";
import type { Repository } from "typeorm";

import { AppException } from "../common/app-exception";
import { FleetSetting } from "../fleet/fleet-setting.entity";
import { FleetSettingsService } from "../fleet/fleet-settings.service";
import { HostGitRoot } from "../hosts/host-git-root.entity";
import { HostService } from "../hosts/host-service.entity";
import { Host } from "../hosts/host.entity";
import { HostsService } from "../hosts/hosts.service";
import { PersonalFeed } from "../notifications/personal-feed";
import { PrefsService } from "../prefs/prefs.service";
import { UserHostPref } from "../prefs/user-host-pref.entity";
import { UserLayout } from "../prefs/user-layout.entity";
import { fakeAgentReleases } from "../testing/fake-agent-releases";
import { fakeDataSource } from "../testing/fake-data-source";
import { FakeRepository } from "../testing/fake-repository";
import { ApiFleetGateway } from "./fleet-gateway";
import type { McpUserIdentity } from "./user-mcp-keys.service";

/** The token's person's screens, language and notices, over the preference service and the feed the routes use. */

const SCOPE = "org-a";
const ME = "user-alice";
const OTHER = "user-bob";

/** A read hands out a copy, as a database does: the compare of a save must not see the stored object. */
function copyingRows<T extends object>(repo: Repository<T>): Repository<T> {
  const copied = new Set<PropertyKey>(["find", "findOne", "save"]);
  return new Proxy(repo, {
    get: (target, key) => {
      const value = Reflect.get(target, key) as unknown;
      if (!copied.has(key) || typeof value !== "function") return value;
      return async (...args: unknown[]) => structuredClone(await (value as (...rest: unknown[]) => Promise<unknown>).apply(target, args));
    },
  });
}

function setup() {
  const hosts = new HostsService(
    new FakeRepository<Host>({ tags: [], capabilities: [], sortOrder: 0, enabled: true }).asRepository(),
    new FakeRepository<HostService>().asRepository(),
    new FakeRepository<HostGitRoot>().asRepository(),
    new FleetSettingsService(new FakeRepository<FleetSetting>().asRepository()),
    fakeAgentReleases(),
    fakeDataSource(),
  );
  const layouts = new FakeRepository<UserLayout>({ isDefault: false, updatedAt: new Date(), get createdAt() { return new Date(); } } as Partial<UserLayout>);
  const prefs = new PrefsService(copyingRows(layouts.asRepository()), copyingRows(new FakeRepository<UserHostPref>({ updatedAt: new Date() }).asRepository()), hosts);
  const languages = new Map<string, string | null>();
  const locale = { read: async (userId: string) => languages.get(userId) ?? null, write: async (userId: string, next: string | null) => { languages.set(userId, next); } };
  const feed = new PersonalFeed();
  const audit = mock();
  const as = (tier: McpUserIdentity["effectiveTier"], userId = ME) => {
    const identity: McpUserIdentity = { keyId: "tok-1", userId, organizationId: SCOPE, tier, effectiveTier: tier, keyName: "laptop", canApprove: false, credential: "mcp-token" };
    return new ApiFleetGateway(identity, { audit, hosts, account: { prefs, locale, feed }, origin: "https://pdmux.example.test", scopeLabel: "my fleet" } as never);
  };
  return { as, prefs, hosts, languages, feed, audit };
}

const codeOf = (work: Promise<unknown>): Promise<string> =>
  work.then(() => "accepted", (error: unknown) => (error instanceof AppException ? error.code : String((error as { code?: unknown }).code)));

interface Preferences { locale: string | null; layouts: Array<{ name: string; payload: Record<string, unknown>; revision: number }>; hostPrefs: Record<string, unknown> }
const notice = (hostId: string) => ({ kind: "session.notification", hostId, hostName: null, session: null, url: "/terminals", text: {} }) as never;

describe("[TC-PDMCP-285] the person's screen settings", () => {
  it("[TC-PDMCP-285] gives their language, layouts and card settings, and nobody else's", async () => {
    const { as, prefs, hosts, languages, audit } = setup();
    const host = await hosts.create(SCOPE, { label: "build-01" });
    languages.set(ME, "ko");
    await prefs.putLayout(ME, "default", { grid: "1x1" }, true);
    await prefs.putLayout(OTHER, "default", { grid: "3x3" }, true);
    await prefs.putHostPref(ME, SCOPE, host.id, { agents: false });
    const mine = (await as("read").preferences()) as Preferences;
    expect([mine.locale, mine.layouts.map((layout) => layout.payload), mine.hostPrefs]).toEqual(["ko", [{ grid: "1x1" }], { [host.id]: { agents: false } }]);
    expect(audit).not.toHaveBeenCalled();
  });
});

describe("[TC-PDMCP-286] a host of another scope is not there", () => {
  it("[TC-PDMCP-286] leaves its card settings out and refuses to set them", async () => {
    const { as, prefs, hosts } = setup();
    const theirs = await hosts.create("org-b", { label: "theirs" });
    await prefs.putHostPref(ME, "org-b", theirs.id, { agents: false });
    expect(((await as("operate").preferences()) as Preferences).hostPrefs).toEqual({});
    expect(await codeOf(as("operate").hostWidgetsSet(theirs.id, { agents: true }))).toBe("HOST_NOT_FOUND");
    expect(await codeOf(as("operate").hostWidgetsSet(theirs.id, null))).toBe("HOST_NOT_FOUND");
    expect((await prefs.read(ME)).hostPrefs[theirs.id]).toEqual({ agents: false });
  });
});

describe("[TC-PDMCP-287] layouts change for the token's person only", () => {
  it("[TC-PDMCP-287] creates, saves, renames and deletes theirs", async () => {
    const { as, prefs } = setup();
    await prefs.createLayout(OTHER, "Theirs", { grid: "3x3" });
    const made = await as("operate").layoutCreate("Work", { grid: "2x2" });
    await as("operate").layoutUpdate(made.name, { payload: { grid: "1x2" }, baseRevision: made.revision });
    await as("operate").layoutUpdate(made.name, { label: "Ship" });
    expect((await prefs.read(ME)).layouts[0]?.payload).toMatchObject({ grid: "1x2", label: "Ship" });
    expect(await codeOf(as("operate", OTHER).layoutDelete(made.name))).toBe("LAYOUT_NOT_FOUND");
    await as("operate").layoutDelete(made.name);
    expect((await prefs.read(ME)).layouts).toEqual([]);
    expect((await prefs.read(OTHER)).layouts.map((layout) => layout.payload.label)).toEqual(["Theirs"]);
  });
});

describe("[TC-PDMCP-288] a save names the revision it was made on", () => {
  it("[TC-PDMCP-288] refuses an old one or none, and keeps what is there", async () => {
    const { as, prefs } = setup();
    const made = await as("operate").layoutCreate("Work", { grid: "2x2" });
    await as("operate").layoutUpdate(made.name, { payload: { grid: "1x2" }, baseRevision: made.revision });
    expect(await codeOf(as("operate").layoutUpdate(made.name, { payload: { grid: "3x3" }, baseRevision: made.revision }))).toBe("LAYOUT_REVISION_CHANGED");
    expect(await codeOf(as("operate").layoutUpdate(made.name, { payload: { grid: "3x3" } }))).toBe("VALIDATION_ERROR");
    expect(await codeOf(as("operate").layoutUpdate(made.name, {}))).toBe("VALIDATION_ERROR");
    expect((await prefs.read(ME)).layouts[0]?.payload.grid).toBe("1x2");
    expect(await codeOf(as("operate").layoutUpdate("layout-gone", { payload: {}, baseRevision: 0 }))).toBe("LAYOUT_NOT_FOUND");
  });
});

/** A screen as the dashboard saves it, holding one host of the token's scope and one of another. */
async function mixedLayout() {
  const made = setup();
  const mine = await made.hosts.create(SCOPE, { label: "build-01" });
  const theirs = await made.hosts.create("org-b", { label: "theirs" });
  const payload = {
    slots: [{ id: "p1", hostId: theirs.id, session: "private-session", name: "private-name" }, { id: "p2", hostId: mine.id, session: "main" }],
    dockTarget: { hostId: theirs.id, repo: "private-repo" },
    filesTarget: { hostId: theirs.id, path: "/private-path" },
    cards: { [theirs.id]: { agents: false }, [mine.id]: { agents: true } },
  };
  const { name, revision } = await made.prefs.createLayout(ME, "Mixed", payload);
  const whole = () => made.prefs.read(ME).then((view) => view.layouts.find((layout) => layout.name === name)!.payload);
  return { ...made, mine, theirs, payload, name, revision, whole };
}

describe("[TC-PDMCP-344] a layout is given without what is on another scope's hosts", () => {
  it.each(["read", "operate", "admin"] as const)("[TC-PDMCP-344] leaves it out of what the %s tier reads", async (tier) => {
    const { as, mine, theirs } = await mixedLayout();
    const [layout] = ((await as(tier).preferences()) as Preferences).layouts as Array<{ payload: Record<string, unknown>; partial?: boolean }>;
    expect(layout?.partial).toBe(true);
    // A pane left out stays as an empty cell, so the others keep their places.
    expect(layout?.payload).toMatchObject({ slots: [null, { id: "p2", hostId: mine.id, session: "main" }], dockTarget: null, filesTarget: null, cards: { [mine.id]: { agents: true } } });
    expect(JSON.stringify(layout)).not.toMatch(/private-/);
    expect(JSON.stringify(layout)).not.toContain(theirs.id);
  });

  it("[TC-PDMCP-344] leaves it out of a rename's answer and of a refused save", async () => {
    const { as, name, revision, theirs } = await mixedLayout();
    const renamed = await as("operate").layoutUpdate(name, { label: "Ship" });
    const refused = await as("operate").layoutUpdate(name, { payload: {}, baseRevision: revision }).catch((error: unknown) => error as AppException);
    expect((refused as AppException).code).toBe("LAYOUT_REVISION_CHANGED");
    const told = JSON.stringify([renamed, (refused as AppException).details]);
    expect(told).not.toMatch(/private-/);
    expect(told).not.toContain(theirs.id);
  });

  it("[TC-PDMCP-344] gives a layout of the token's own hosts whole, unmarked", async () => {
    const { as, hosts } = setup();
    const host = await hosts.create(SCOPE, { label: "build-01" });
    const payload = { slots: [null, { id: "p1", hostId: host.id, session: "main" }], cards: { [host.id]: { agents: false } } };
    const made = await as("operate").layoutCreate("Own", payload);
    const [layout] = ((await as("read").preferences()) as Preferences).layouts as Array<{ payload: Record<string, unknown>; partial?: boolean }>;
    expect([layout?.partial, layout?.payload]).toEqual([undefined, made.payload]);
  });
});

describe("[TC-PDMCP-345] what was not given is not saved over", () => {
  it("[TC-PDMCP-345] refuses the contents, keeps them, and says so in a delete's plan", async () => {
    const { as, name, payload, whole } = await mixedLayout();
    const operate = as("operate");
    const { layouts: [seen] } = (await operate.preferences()) as { layouts: Array<{ revision: number; payload: Record<string, unknown> }> };
    expect(await codeOf(operate.layoutUpdate(name, { payload: seen!.payload, baseRevision: seen!.revision }))).toBe("LAYOUT_OUT_OF_SCOPE");
    expect(await whole()).toMatchObject(payload);
    await operate.layoutUpdate(name, { label: "Ship" });
    expect(await whole()).toMatchObject(payload);
    expect((await operate.layoutDeletePlan(name)).willDestroy[0]?.note).toContain("outside this token's scope");
  });
});

describe("[TC-PDMCP-289] deleting a layout is planned first", () => {
  it("[TC-PDMCP-289] names the layout and deletes nothing", async () => {
    const { as, prefs } = setup();
    const made = await as("operate").layoutCreate("Work", { grid: "2x2" });
    expect(await as("operate").layoutDeletePlan(made.name)).toEqual({ willDestroy: [{ type: "layout", id: made.name, label: "Work" }], reversible: false, retryWith: { name: made.name, confirm: true } });
    expect((await prefs.read(ME)).layouts).toHaveLength(1);
    expect(await codeOf(as("operate").layoutDeletePlan("default"))).toBe("LAYOUT_BUILT_IN");
    expect(await codeOf(as("operate").layoutDeletePlan("layout-gone"))).toBe("LAYOUT_NOT_FOUND");
  });
});

describe("[TC-PDMCP-290] card settings and language are stored as the screen stores them", () => {
  it("[TC-PDMCP-290] sets and clears a host's card, and saves a canonical tag", async () => {
    const { as, prefs, hosts, languages } = setup();
    const host = await hosts.create(SCOPE, { label: "build-01" });
    await as("operate").hostWidgetsSet(host.id, { agents: false });
    expect((await prefs.read(ME)).hostPrefs).toEqual({ [host.id]: { agents: false } });
    await as("operate").hostWidgetsSet(host.id, null);
    expect((await prefs.read(ME)).hostPrefs).toEqual({});
    expect(await as("operate").languageSet("pt-br")).toEqual({ locale: "pt-BR" });
    expect(languages.get(ME)).toBe("pt-BR");
    expect(await codeOf(as("operate").languageSet("not a tag"))).toBe("VALIDATION_ERROR");
    await as("operate").languageSet(null);
    expect(languages.get(ME)).toBeNull();
  });
});

describe("[TC-PDMCP-291] the read tier changes no screen", () => {
  it("[TC-PDMCP-291] is refused by the gateway too", async () => {
    const { as, prefs, languages } = setup();
    const read = as("read");
    for (const work of [read.layoutCreate("x", {}), read.layoutUpdate("default", { label: "x" }), read.layoutDelete("default"), read.layoutDeletePlan("default"), read.hostWidgetsSet("h", {}), read.languageSet("ko")]) {
      expect(await codeOf(work)).toBe("MCP_TIER_INSUFFICIENT");
    }
    expect([(await prefs.read(ME)).layouts, languages.size]).toEqual([[], 0]);
  });
});

describe("[TC-PDMCP-292] screen changes are on the trail without their contents", () => {
  it("[TC-PDMCP-292] names what changed, not what is on a screen", async () => {
    const { as, hosts, audit } = setup();
    const host = await hosts.create(SCOPE, { label: "build-01" });
    const made = await as("operate").layoutCreate("Work", { grid: "secret-grid" });
    await as("operate").layoutUpdate(made.name, { payload: { grid: "other-grid" }, baseRevision: made.revision });
    await as("operate").hostWidgetsSet(host.id, { note: "secret-note" });
    await as("operate").languageSet("ko");
    await as("operate").layoutDelete(made.name);
    expect(audit.mock.calls.map(([row]) => (row as { tool: string }).tool)).toEqual(["layout_create", "layout_update", "host_widgets_set", "language_set", "layout_delete"]);
    expect(JSON.stringify(audit.mock.calls)).not.toMatch(/secret-|other-grid/);
  });
});

describe("[TC-PDMCP-293] notices since a cursor", () => {
  it("[TC-PDMCP-293] gives a cursor first, then what came after it in the token's scope", async () => {
    const { as, feed, audit } = setup();
    feed.add(SCOPE, notice("before"));
    const first = (await as("operate").notifications()) as { items: unknown[]; cursor: string };
    expect(first.items).toEqual([]);
    feed.add(SCOPE, notice("after"));
    feed.add("org-b", notice("theirs"));
    const next = (await as("operate").notifications(first.cursor)) as { items: Array<{ hostId: string }> };
    expect(next.items.map((item) => item.hostId)).toEqual(["after"]);
    expect(audit).not.toHaveBeenCalled();
  });
});

describe("[TC-PDMCP-294] notices are not for the read tier", () => {
  it("[TC-PDMCP-294] is refused by the gateway too", async () => {
    expect(await codeOf(setup().as("read").notifications())).toBe("MCP_TIER_INSUFFICIENT");
  });
});

describe("[TC-PDMCP-295] an approval reaches who may answer it", () => {
  it("[TC-PDMCP-295] leaves another person's approval out unless the token is the admin's", async () => {
    const { as, feed } = setup();
    const { cursor } = (await as("operate").notifications()) as { cursor: string };
    feed.add(SCOPE, { ...(notice("approval") as object), audience: { approvalOwnerId: OTHER } } as never);
    const seen = async (tier: "operate" | "admin", userId = ME) => ((await as(tier, userId).notifications(cursor)) as { items: unknown[] }).items.length;
    expect([await seen("operate"), await seen("admin"), await seen("operate", OTHER)]).toEqual([0, 1, 1]);
  });
});

describe("[TC-PDMCP-306] text the database cannot hold is refused", () => {
  it("[TC-PDMCP-306] stores no layout or card that holds it", async () => {
    const { as, prefs, hosts } = setup();
    const host = await hosts.create(SCOPE, { label: "build-01" });
    const made = await as("operate").layoutCreate("Work", { grid: "1x1" });
    for (const bad of ["a\u0000", "\ud83d"]) {
      expect(await codeOf(as("operate").layoutCreate(bad, {}))).toBe("TEXT_NOT_STORABLE");
      expect(await codeOf(as("operate").layoutCreate("x", { note: bad }))).toBe("TEXT_NOT_STORABLE");
      expect(await codeOf(as("operate").layoutUpdate(made.name, { label: bad }))).toBe("TEXT_NOT_STORABLE");
      expect(await codeOf(as("operate").hostWidgetsSet(host.id, { note: bad }))).toBe("TEXT_NOT_STORABLE");
    }
    const mine = await prefs.read(ME);
    expect([mine.layouts.map((layout) => [layout.payload.grid, layout.payload.label]), mine.hostPrefs]).toEqual([[["1x1", "Work"]], {}]);
  });
});
