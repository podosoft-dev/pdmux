import { afterEach, describe, expect, it } from "bun:test";
import type { AgentUsage } from "@pdmux/protocol";

import type { HostView } from "../hosts/host-view";
import { cleanEngineRuns, type Json } from "./engine-run.fixture";
import { AccountUsage } from "./host-usage";
import { fleet, MINUTE, reported, type Fleet } from "./pick-fleet.fixture";
import { orderCandidates } from "./pick-look";

/** Which host a `session.pick` takes a session on when it goes by what the hosts' accounts have left. */

afterEach(cleanEngineRuns);

const HOUR = 60 * MINUTE;
const NOW = Date.parse("2026-12-16T09:00:00Z");
const MOST: Json = { order: "mostRemaining", program: "claude" };

const view = (id: string, usage: AgentUsage[], extra: Partial<HostView> = {}): HostView => ({ id, label: id, online: true, enabled: true, tags: [], usage, accountLabels: {}, clockBehindMs: 0, ...extra }) as unknown as HostView;

/** The hosts of `views` in the order they are tried, with what each has left. */
function tried(views: HostView[], program = "claude"): string[] {
  const usage = new AccountUsage(views, program, NOW);
  const candidates = views.map(({ id }) => ({ hostId: id }));
  usage.sort(candidates);
  return candidates.map(({ hostId }) => `${hostId}:${usage.leftOn(hostId)?.remainingPct ?? "?"}`);
}

/** Three hosts with one session each, and what their accounts have left at the next run's start. */
async function three(left: Record<string, Record<string, number>>): Promise<Fleet> {
  const at = await fleet({ h1: ["w1"], h2: ["w1"], h3: ["w1"] });
  const next = at.f.clock.now + MINUTE;
  for (const [id, limits] of Object.entries(left)) at.views[id] = { usage: [reported(next, limits)] };
  return at;
}

describe("[TC-PDAUTO-602] mostRemaining takes the host whose account has the most left", () => {
  it("[TC-PDAUTO-602] by the tightest limit of each, and goes on to the next host when one is refused", async () => {
    const at = await three({ h1: { session: 95, weekly: 20 }, h2: { session: 50, weekly: 60 }, h3: { session: 90, weekly: 40 } });
    const workflow = await at.workflow(MOST);
    const run = await at.start(workflow);
    expect((await at.pick(run)).output).toMatchObject({ hostId: "h2", usage: { remainingPct: 50, window: "session", measuredAt: "2026-12-16T00:01:00.000Z", stale: false } });
    at.refused.add("h2/w1");
    const next = [await at.go(workflow)];
    at.refused.add("h3/w1");
    expect([...next, await at.go(workflow)]).toEqual(["h3/w1", "h1/w1"]);
  });

  it("[TC-PDAUTO-602] says what the hosts behind it had left", async () => {
    const at = await three({ h1: { weekly: 20 }, h2: { weekly: 60 } });
    const { output } = await at.pick(await at.start(await at.workflow(MOST)));
    expect(output?.skipped).toEqual([
      { hostId: "h1", hostLabel: "h1", reason: "behind", usage: { remainingPct: 20, window: "weekly", measuredAt: "2026-12-16T00:01:00.000Z", stale: false }, sessions: [] },
      { hostId: "h3", hostLabel: "h3", reason: "behind", usage: null, sessions: [] },
    ]);
  });

  it("[TC-PDAUTO-602] never adds a host and never takes one away", async () => {
    const at = await three({ h1: { weekly: 99 }, h2: { weekly: 98 }, h3: { weekly: 0 } });
    Object.assign(at.views.h1!, { online: false });
    Object.assign(at.views.h2!, { enabled: false });
    const workflow = await at.workflow(MOST);
    expect(await at.go(workflow)).toBe("h3/w1");
    expect(await at.go(await at.workflow({ ...MOST, keepFree: 1 }))).toBe("waiting");
  });

  it("[TC-PDAUTO-602] keeps the order of the list between hosts with as much left, and within a host", async () => {
    const at = await fleet({ h1: ["w1", "w2"], h2: ["w1", "w2"], h3: ["w1"] });
    const next = at.f.clock.now + MINUTE;
    at.views.h1 = { usage: [reported(next, { weekly: 10 })] };
    at.views.h2 = { usage: [reported(next, { weekly: 70 })] };
    at.views.h3 = { usage: [reported(next, { weekly: 70 })] };
    const workflow = await at.workflow(MOST);
    const took: string[] = [];
    for (const name of ["h2/w1", "h2/w2", "h3/w1", "h1/w1"]) {
      took.push(await at.go(workflow));
      at.refused.add(name);
    }
    expect(took).toEqual(["h2/w1", "h2/w2", "h3/w1", "h1/w1"]);
  });

  it("[TC-PDAUTO-602] reads the numbers of the AI CLI it names and no other's", () => {
    const views = [view("h1", [reported(NOW, { weekly: 90 }, { provider: "codex" }), reported(NOW, { weekly: 30 })]), view("h2", [reported(NOW, { weekly: 50 })])];
    expect([tried(views), tried(views, "codex")]).toEqual([["h2:50", "h1:30"], ["h1:90", "h2:?"]]);
  });

  it("[TC-PDAUTO-602] an order gives a list of its own, with everything in it, and leaves the one it was given", async () => {
    const line = ["h1", "h2", "h3", "h2"].map((hostId, at) => ({ hostId, at }));
    const given = [...line];
    const usage = new AccountUsage([view("h2", [reported(NOW, { weekly: 50 })]), view("h3", [reported(NOW, { weekly: 90 })])], "claude", NOW);
    const turns = { sort: async (_workflowId: string, candidates: { hostId: string }[]) => { candidates.reverse(); } };
    const by = async (order: unknown) => (await orderCandidates(line, order, { workflowId: "w", turns, usage })).map(({ hostId, at }) => `${hostId}:${at}`);
    expect(await by("mostRemaining")).toEqual(["h3:2", "h2:1", "h2:3", "h1:0"]);
    expect(await by("leastRecent")).toEqual(["h2:3", "h3:2", "h2:1", "h1:0"]);
    for (const order of ["listed", undefined]) expect(await by(order)).toEqual(["h1:0", "h2:1", "h3:2", "h2:3"]);
    expect(line).toEqual(given);
  });

  it.each<[string, Json]>([["listed", { order: "listed" }], ["leastRecent", { order: "leastRecent" }], ["none", {}]])("[TC-PDAUTO-602] with the order %s nothing is said of usage, and it decides nothing", async (_name, order) => {
    const at = await three({ h1: { weekly: 1 }, h2: { weekly: 99 } });
    const { output } = await at.pick(await at.start(await at.workflow({ program: "claude", ...order })));
    expect(output?.hostId).toBe("h1");
    expect(JSON.stringify(output)).not.toContain("usage");
  });
});

describe("[TC-PDAUTO-603] one account on several hosts is judged once", () => {
  it("[TC-PDAUTO-603] [TC-PDAUTO-680] by the account's value, the most used of the window, wherever that was measured", () => {
    const older = view("h1", [reported(NOW, { weekly: 78 }, { account: "work", ago: 3 * MINUTE })]);
    const newer = view("h2", [reported(NOW, { weekly: 63 }, { account: "Work ", ago: MINUTE })]);
    const other = view("h3", [reported(NOW, { weekly: 70 }, { account: "home" })]);
    expect(tried([older, newer, other])).toEqual(["h3:70", "h1:63", "h2:63"]);
    expect(tried([newer, older, other])).toEqual(["h3:70", "h2:63", "h1:63"]);
    // An idle session has just drawn the number it heard long ago, and its host sends it with the time of now.
    const redrawn = view("h4", [reported(NOW, { weekly: 82 }, { account: "work" })]);
    expect(tried([older, newer, other, redrawn])).toEqual(["h3:70", "h1:63", "h2:63", "h4:63"]);
    expect(new AccountUsage([newer, redrawn], "claude", NOW).leftOn("h4")).toEqual({ remainingPct: 63, window: "weekly", measuredAt: "2026-12-16T08:59:00.000Z", stale: false });
  });

  it("[TC-PDAUTO-680] so a pick does not go to an account for the old number of an idle host", async () => {
    const at = await three({});
    const next = at.f.clock.now + MINUTE;
    at.views.h1 = { usage: [reported(next, { weekly: 37 }, { account: "work" })] };
    at.views.h2 = { usage: [reported(next, { weekly: 30 }, { account: "home" })] };
    at.views.h3 = { usage: [reported(next, { weekly: 18 }, { account: "work", ago: 27 * MINUTE })] };
    const { output } = await at.pick(await at.start(await at.workflow(MOST)));
    expect(output).toMatchObject({ hostId: "h2", usage: { remainingPct: 30 } });
    expect((output?.skipped as Json[]).map(({ hostId, usage }) => [hostId, (usage as Json).remainingPct, (usage as Json).measuredAt])).toEqual([["h1", 18, "2026-12-15T23:34:00.000Z"], ["h3", 18, "2026-12-15T23:34:00.000Z"]]);
  });

  it("[TC-PDAUTO-680] says when the tightest limit was measured, not the others", () => {
    const usage = new AccountUsage([
      view("h1", [reported(NOW, { session: 20, weekly: 60 }, { account: "work", ago: 3 * HOUR, resets: { session: HOUR } })]),
      view("h2", [reported(NOW, { weekly: 55 }, { account: "work" })]),
    ], "claude", NOW);
    for (const id of ["h1", "h2"]) expect(usage.leftOn(id)).toEqual({ remainingPct: 20, window: "session", measuredAt: "2026-12-16T06:00:00.000Z", stale: true });
  });

  it("[TC-PDAUTO-603] also when the step may not pick there, and without naming that host", async () => {
    const at = await three({});
    const next = at.f.clock.now + MINUTE;
    at.views.h1 = { tags: ["build"], usage: [reported(next, { weekly: 95 }, { account: "work", ago: 9 * MINUTE })] };
    at.views.h2 = { tags: ["build"], usage: [reported(next, { weekly: 50 }, { account: "home" })] };
    at.views.h3 = { usage: [reported(next, { weekly: 10 }, { account: "work" })] };
    const { output } = await at.pick(await at.start(await at.workflow({ ...MOST, tags: ["build"] })));
    expect(output).toMatchObject({ hostId: "h2", usage: { remainingPct: 50 }, skipped: [{ hostId: "h1", usage: { remainingPct: 10, measuredAt: "2026-12-16T00:01:00.000Z" } }] });
    expect(JSON.stringify(output)).not.toContain("h3");
  });

  it("[TC-PDAUTO-603] compares the times on the server's clock", () => {
    // By its own clock, ten minutes ahead, h2 measured last; by the server's it was h1. Without a reset only the times tell.
    const undated = (usage: AgentUsage): AgentUsage => ({ ...usage, windows: usage.windows.map((window) => ({ ...window, resetsAt: null })) });
    const right = view("h1", [undated(reported(NOW, { weekly: 80 }, { account: "work", ago: MINUTE }))]);
    const ahead = view("h2", [undated(reported(NOW, { weekly: 30 }, { account: "work", ago: 5 * MINUTE, behind: -10 * MINUTE }))], { clockBehindMs: -10 * MINUTE });
    expect(tried([right, ahead])).toEqual(["h1:80", "h2:80"]);
    expect(new AccountUsage([ahead], "claude", NOW).leftOn("h2")?.measuredAt).toBe("2026-12-16T08:55:00.000Z");
  });

  it("[TC-PDAUTO-603] goes by the label a person gave the host, also on one that measured nothing", () => {
    const measured = view("h1", [reported(NOW, { weekly: 40 }, { account: "work" })]);
    const labelled = view("h2", [], { accountLabels: { claude: "WORK" } });
    expect(tried([labelled, measured, view("h3", [])])).toEqual(["h2:40", "h1:40", "h3:?"]);
  });

  it("[TC-PDAUTO-603] a later report that could not read the limits does not hide the one that did", () => {
    const measured = view("h1", [reported(NOW, { weekly: 40 }, { account: "work", ago: HOUR })]);
    const unread = view("h2", [reported(NOW, {}, { account: "work" })]);
    expect(tried([unread, measured])).toEqual(["h2:40", "h1:40"]);
  });

  it("[TC-PDAUTO-603] leaves out a host that is away: what it last said is not what is left now", () => {
    const away = view("h1", [reported(NOW, { weekly: 5 }, { account: "work" })], { online: false });
    const here = view("h2", [reported(NOW, { weekly: 40 }, { account: "work", ago: HOUR })]);
    expect(tried([away, here])).toEqual(["h2:40", "h1:?"]);
  });

  it("[TC-PDAUTO-603] says which account it is, the same on each of its hosts, and none where nobody named one", () => {
    const usage = (program: string | null) => new AccountUsage([
      view("h1", [reported(NOW, { weekly: 40 }, { account: "Work" })]), view("h2", [], { accountLabels: { claude: "work" } }), view("h3", [reported(NOW, { weekly: 60 })]),
    ], program, NOW);
    const claude = usage("claude");
    expect([claude.accountOn("h1")?.label, claude.accountOn("h2")?.label, claude.accountOn("h3")]).toEqual(["Work", "work", null]);
    expect(claude.accountOn("h1")?.key).toBe(claude.accountOn("h2")!.key);
    expect([usage(null).accountOn("h1"), usage(null).leftOn("h1"), usage("codex").accountOn("h1")]).toEqual([null, null, null]);
  });

  it("[TC-PDAUTO-603] hosts whose account nobody named go by their own measure, each", () => {
    expect(tried([view("h1", [reported(NOW, { weekly: 40 }, { ago: MINUTE })]), view("h2", [reported(NOW, { weekly: 80 }, { ago: HOUR })]), view("h3", [reported(NOW, { weekly: 60 })])])).toEqual(["h2:80", "h3:60", "h1:40"]);
  });

  it("[TC-PDAUTO-603] a measure whose time is not known counts as the oldest, and still counts", () => {
    const untimed = (pct: number): AgentUsage => ({ ...reported(NOW, { weekly: pct }, { account: "work" }), ts: null });
    expect(tried([view("h1", [untimed(90)]), view("h2", [reported(NOW, { weekly: 20 }, { account: "work", ago: 9 * HOUR })])])).toEqual(["h1:20", "h2:20"]);
    const alone = [view("h1", [untimed(90)]), view("h2", [], { accountLabels: { claude: "work" } })];
    expect(tried(alone)).toEqual(["h1:90", "h2:90"]);
    expect(new AccountUsage(alone, "claude", NOW).leftOn("h2")).toEqual({ remainingPct: 90, window: "weekly", measuredAt: null, stale: false });
  });
});

describe("[TC-PDAUTO-604] old measures, limits that were reset and hosts nobody measured", () => {
  it("[TC-PDAUTO-604] an old measure counts in the order and says that it is old", () => {
    const usage = (ago: number) => new AccountUsage([view("h1", [reported(NOW, { weekly: 90 }, { ago })])], "claude", NOW).leftOn("h1")?.stale;
    expect([usage(2 * HOUR), usage(2 * HOUR + 1_000), usage(9 * HOUR)]).toEqual([false, true, true]);
    expect(tried([view("h1", [reported(NOW, { weekly: 50 })]), view("h2", [reported(NOW, { weekly: 90 }, { ago: 9 * HOUR })])])).toEqual(["h2:90", "h1:50"]);
  });

  it("[TC-PDAUTO-604] a limit whose reset has passed is whole again, and the others still count", () => {
    const reset = (limits: Record<string, number>) => new AccountUsage([view("h1", [reported(NOW, limits, { ago: HOUR, resets: { session: 0 } })])], "claude", NOW).leftOn("h1");
    expect(reset({ session: 3 })).toMatchObject({ remainingPct: 100, window: null });
    expect(reset({ session: 3, weekly: 40 })).toMatchObject({ remainingPct: 40, window: "weekly" });
    const soon = new AccountUsage([view("h1", [reported(NOW, { session: 3 }, { resets: { session: 1_000 } })])], "claude", NOW);
    expect(soon.leftOn("h1")).toMatchObject({ remainingPct: 3 });
  });

  it("[TC-PDAUTO-604] hosts nobody measured come after the last with something left and before one that is used up", () => {
    const views = [
      view("used", [reported(NOW, { session: 100, weekly: 0 })]),
      view("silent", []),
      // What the agent sends for a CLI that runs and whose numbers it cannot read: a row, the present time, no limit.
      view("unread", [reported(NOW, {})]),
      view("empty", [reported(NOW, { weekly: null })]),
      view("last", [reported(NOW, { weekly: 1 })]),
    ];
    expect(tried(views)).toEqual(["last:1", "silent:?", "unread:?", "empty:?", "used:0"]);
  });

  it("[TC-PDAUTO-604] takes one nobody measured, and says so", async () => {
    const at = await three({ h1: { weekly: 0 } });
    const { output } = await at.pick(await at.start(await at.workflow(MOST)));
    expect([output?.hostId, output?.usage]).toEqual(["h2", null]);
  });
});

/** What a host sends of an account whose limits have all reset, the last of them `since` ms before `now`. */
const allReset = (since: number, given: Parameters<typeof reported>[2] = {}, now = NOW): AgentUsage => ({ ...reported(now, {}, given), processes: 0, resetAt: Math.floor((now - since) / 1000) });
const leftOn = (id: string, ...views: HostView[]) => new AccountUsage(views, "claude", NOW).leftOn(id);

describe("[TC-PDAUTO-617] an account whose limits have all reset has everything left", () => {
  it("[TC-PDAUTO-617] counts as 100, names no limit, and is as old as its measure", () => {
    expect(leftOn("h1", view("h1", [allReset(2 * HOUR, { ago: 30 * HOUR })]))).toEqual({ remainingPct: 100, window: null, measuredAt: "2026-12-15T03:00:00.000Z", stale: true });
    expect(leftOn("h1", view("h1", [allReset(MINUTE, { ago: HOUR })]))).toEqual({ remainingPct: 100, window: null, measuredAt: "2026-12-16T08:00:00.000Z", stale: false });
  });

  it("[TC-PDAUTO-617] is tried first, and one whose limits nobody could read is not taken for it", () => {
    const views = [
      view("some", [reported(NOW, { weekly: 99 })]),
      // A CLI that runs and whose numbers the agent cannot read, and what an agent from before the field sends of a reset account.
      view("unread", [reported(NOW, {})]),
      view("reset", [allReset(HOUR, { ago: 5 * HOUR })]),
      view("used", [reported(NOW, { weekly: 0 })]),
    ];
    expect(tried(views)).toEqual(["reset:100", "some:99", "unread:?", "used:0"]);
    expect(leftOn("unread", ...views)).toBeNull();
  });

  it("[TC-PDAUTO-617] a limit that is open says more than a reset beside it", () => {
    expect(leftOn("h1", view("h1", [{ ...reported(NOW, { weekly: 40 }), resetAt: NOW / 1000 - 60 }]))).toMatchObject({ remainingPct: 40, window: "weekly" });
  });

  it("[TC-PDAUTO-617] a pick takes its host and says so", async () => {
    const at = await three({ h1: { weekly: 60 } });
    const next = at.f.clock.now + MINUTE;
    at.views.h2 = { usage: [reported(next, {})] };
    at.views.h3 = { usage: [allReset(HOUR, { ago: 3 * HOUR }, next)] };
    const { output } = await at.pick(await at.start(await at.workflow(MOST)));
    expect([output?.hostId, output?.usage]).toEqual(["h3", { remainingPct: 100, window: null, measuredAt: "2026-12-15T21:01:00.000Z", stale: true }]);
    expect((output?.skipped as Json[]).map(({ hostId, usage }) => [hostId, usage && (usage as Json).remainingPct])).toEqual([["h1", 60], ["h2", null]]);
  });

  it("[TC-PDAUTO-617] a limit of the account that is open on another host wins, whenever it was measured", () => {
    const both = (first: AgentUsage, second: AgentUsage) => [tried([view("h1", [first]), view("h2", [second])]), tried([view("h1", [second]), view("h2", [first])])];
    const spent = (ago: number) => reported(NOW, { weekly: 40 }, { account: "work", ago });
    const reset = (ago: number) => allReset(HOUR, { account: "Work", ago });
    expect(both(reset(5 * HOUR), spent(MINUTE))).toEqual([["h1:40", "h2:40"], ["h1:40", "h2:40"]]);
    expect(both(spent(5 * HOUR), reset(2 * HOUR))).toEqual([["h1:40", "h2:40"], ["h1:40", "h2:40"]]);
  });

  it("[TC-PDAUTO-617] one that does not say when it was measured counts as the oldest, and still counts", () => {
    const untimed = view("h1", [{ ...allReset(HOUR, { account: "work" }), ts: null }]);
    expect(leftOn("h1", untimed)).toEqual({ remainingPct: 100, window: null, measuredAt: null, stale: false });
    expect(leftOn("h1", untimed, view("h2", [reported(NOW, { weekly: 40 }, { account: "work", ago: 9 * HOUR })]))).toMatchObject({ remainingPct: 40, window: "weekly" });
  });

  it("[TC-PDAUTO-617] a reset still to come does not count yet, and neither hides a measure", () => {
    expect(leftOn("h1", view("h1", [allReset(-1_000)]))).toBeNull();
    expect(leftOn("h1", view("h1", [allReset(0)]))).toMatchObject({ remainingPct: 100 });
    const measured = view("h2", [reported(NOW, { weekly: 40 }, { account: "work", ago: HOUR })]);
    expect(tried([view("h1", [allReset(-HOUR, { account: "work" })]), measured])).toEqual(["h1:40", "h2:40"]);
  });

  it("[TC-PDAUTO-617] reads the reset by the server's clock and the measure by the host's, when that is an hour off", () => {
    const off = (id: string, by: number, usage: AgentUsage): HostView => view(id, [usage], { clockBehindMs: by });
    const behind = off("h1", HOUR, allReset(MINUTE, { account: "work", ago: 2 * HOUR, behind: HOUR }));
    expect(leftOn("h1", behind)).toMatchObject({ remainingPct: 100, measuredAt: "2026-12-16T07:00:00.000Z" });
    // Its own clock is past the reset, the server's is not.
    expect(leftOn("h1", off("h1", -HOUR, allReset(-HOUR / 2, { ago: 2 * HOUR, behind: -HOUR })))).toBeNull();
    // By its own clock, an hour ahead, the reset was measured after h2; by the server's it was before.
    const ahead = off("h1", -HOUR, allReset(MINUTE, { account: "work", ago: 2 * HOUR, behind: -HOUR }));
    expect(tried([ahead, view("h2", [reported(NOW, { weekly: 40 }, { account: "work", ago: 1.5 * HOUR })])])).toEqual(["h1:40", "h2:40"]);
  });
});

describe("[TC-PDAUTO-626] an account whose limits have all reset since its host last reported them", () => {
  const since = (limits: Record<string, number | null>, resets: Record<string, number>) => leftOn("h1", view("h1", [reported(NOW, limits, { ago: HOUR, resets })]));

  it("[TC-PDAUTO-626] names no limit, as when the host says so itself", () => {
    expect(since({ session: 3, weekly: 0 }, { session: -1_000, weekly: 0 })).toEqual({ remainingPct: 100, window: null, measuredAt: "2026-12-16T08:00:00.000Z", stale: false });
    expect(since({ session: 3, weekly: null }, { session: -1_000, weekly: -1_000 })).toMatchObject({ remainingPct: 100, window: null });
  });

  it("[TC-PDAUTO-626] and names one while any is open, the tightest of them", () => {
    expect(since({ session: 3, weekly: 40 }, { session: -1_000 })).toMatchObject({ remainingPct: 40, window: "weekly" });
    expect(since({ session: 3, weekly: 0 }, { session: -1_000, weekly: 1_000 })).toMatchObject({ remainingPct: 0, window: "weekly" });
    expect(since({ session: 3, weekly: null }, { session: -1_000 })).toMatchObject({ remainingPct: 100, window: "session" });
  });

  it("[TC-PDAUTO-626] in the output of the pick that takes its host", async () => {
    const at = await three({ h2: { weekly: 60 } });
    const next = at.f.clock.now + MINUTE;
    at.views.h1 = { usage: [reported(next, { session: 1, weekly: 2 }, { ago: MINUTE, resets: { session: 0, weekly: -1_000 } })] };
    const { output } = await at.pick(await at.start(await at.workflow(MOST)));
    expect([output?.hostId, output?.usage]).toEqual(["h1", { remainingPct: 100, window: null, measuredAt: new Date(next - MINUTE).toISOString(), stale: false }]);
  });
});
