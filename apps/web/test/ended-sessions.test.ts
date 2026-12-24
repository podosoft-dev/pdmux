import { afterEach, describe, expect, it, vi } from "vitest";
import type { TerminalSlot } from "@pdmux/core";
import type { HostView, PrefsView } from "../src/lib/dashboard/types";

vi.mock("../src/lib/dashboard/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/dashboard/api")>()),
  hostsApi: { list: vi.fn() },
  prefsApi: { putLayout: vi.fn(), putHostPref: vi.fn() },
}));

const { hostsApi } = await import("../src/lib/dashboard/api");
const { FleetFeed } = await import("../src/lib/dashboard/fleet-feed.svelte");
const { ShellState } = await import("../src/lib/dashboard/shell-state.svelte");
const { FLEET_SETTING_FALLBACK } = await import("../src/lib/dashboard/fleet-settings");

type Session = HostView["sessions"][number];
type Feed = InstanceType<typeof FleetFeed>;

const NATIVE_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const OTHER_ID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

function native(name: string, sessionId = NATIVE_ID): Session {
  return { name, backend: "native", sessionId, attached: 0, windows: 1 };
}

function tmux(name: string, tmuxId: string, createdAt?: number): Session {
  return { name, backend: "tmux", tmuxId, attached: 0, windows: 1, ...(createdAt === undefined ? {} : { createdAt }) };
}

function host(id: string, ...sessions: Session[]): HostView {
  return { id, label: id, enabled: true, online: true, sessions } as unknown as HostView;
}

/** The slot the terminate dialog holds for a session of the list. */
function slotOf(hostId: string, session: Session): TerminalSlot {
  return {
    id: "row",
    hostId,
    kind: "attach",
    backend: session.backend ?? "tmux",
    session: session.name,
    ...(session.sessionId ? { sessionId: session.sessionId } : {}),
    ...(session.tmuxId ? { tmuxId: session.tmuxId } : {}),
  };
}

function listed(feed: Feed): string[] {
  return feed.hosts.flatMap((row) => row.sessions.map((session) => `${row.id}/${session.name}`));
}

/** Answers the next read with these hosts and lets the feed take it. */
async function report(feed: Feed, ...hosts: HostView[]): Promise<void> {
  vi.mocked(hostsApi.list).mockResolvedValueOnce(hosts);
  await feed.refresh();
}

/** A feed listing `session` on host `a`, with that session just ended. */
function endedFeed(session: Session): Feed {
  const feed = new FleetFeed({ initialHosts: [host("a", session)] });
  feed.sessionEnded(slotOf("a", session));
  return feed;
}

afterEach((): void => {
  vi.useRealTimers();
  vi.mocked(hostsApi.list).mockReset();
});

describe("[TC-PDWEB-600] an ended session leaves the list before its host reports again", () => {
  const work = native("work");
  const build = tmux("build", "$1", 100);
  const stays = tmux("stays", "$2", 100);
  const before = (): HostView => host("a", work, build, stays);

  it("goes at once and stays out while the earlier report is answered again", async () => {
    const feed = new FleetFeed({ initialHosts: [before()] });

    feed.sessionEnded(slotOf("a", work));
    expect(listed(feed)).toEqual(["a/build", "a/stays"]);
    feed.sessionEnded(slotOf("a", build));
    expect(listed(feed)).toEqual(["a/stays"]);

    await report(feed, before());
    await report(feed, before());
    expect(listed(feed)).toEqual(["a/stays"]);
  });

  it("stays out when the read after it fails", async () => {
    vi.mocked(hostsApi.list).mockRejectedValue(new Error("offline"));
    const feed = new FleetFeed({ initialHosts: [before()] });

    feed.sessionEnded(slotOf("a", work));
    await feed.refresh();

    expect(feed.error).not.toBeNull();
    expect(listed(feed)).toEqual(["a/build", "a/stays"]);
  });

  it("is gone before the read the shell asks for is answered", async () => {
    let answer!: (hosts: HostView[]) => void;
    vi.mocked(hostsApi.list).mockReturnValueOnce(new Promise<HostView[]>((resolve) => (answer = resolve)));
    const shell = new ShellState({
      hosts: [before()],
      hostsOk: true,
      prefs: { layouts: [], hostPrefs: {} } as unknown as PrefsView,
      prefsOk: true,
      fleet: FLEET_SETTING_FALLBACK,
      relayMessages: {},
    });

    const ending = shell.sessionTerminated(slotOf("a", work));
    expect(listed(shell.feed)).toEqual(["a/build", "a/stays"]);

    answer([before()]);
    await ending;
    expect(listed(shell.feed)).toEqual(["a/build", "a/stays"]);
    shell.stop();
  });
});

describe("[TC-PDWEB-601] a session that did not end shows again after 30 seconds", () => {
  it("is out until the thirtieth second and back with the first read from then on", async () => {
    vi.useFakeTimers();
    const ended = Date.now();
    const work = native("work");
    const feed = endedFeed(work);

    vi.setSystemTime(ended + 29_999);
    await report(feed, host("a", work));
    expect(listed(feed)).toEqual([]);

    vi.setSystemTime(ended + 30_000);
    await report(feed, host("a", work));
    expect(listed(feed)).toEqual(["a/work"]);
  });
});

describe("[TC-PDWEB-602] a report without the session ends the hold", () => {
  it("shows a session a later report lists, within the 30 seconds", async () => {
    const work = native("work");
    const feed = endedFeed(work);

    await report(feed, host("a"));
    await report(feed, host("a", work));

    expect(listed(feed)).toEqual(["a/work"]);
  });
});

describe("[TC-PDWEB-603] only the ended session is left out", () => {
  it("keeps the other sessions, the same id on another host and in the other engine", async () => {
    const work = native("work");
    const others = (): HostView[] => [
      host("a", work, native("second", OTHER_ID), { ...tmux("same-id", "$1"), sessionId: NATIVE_ID }),
      host("b", native("elsewhere")),
    ];
    const feed = new FleetFeed({ initialHosts: others() });

    feed.sessionEnded(slotOf("a", work));
    await report(feed, ...others());

    expect(listed(feed)).toEqual(["a/second", "a/same-id", "b/elsewhere"]);
  });

  it("takes nothing out for a slot that names no session id", () => {
    const feed = new FleetFeed({ initialHosts: [host("a", native("work"))] });

    feed.sessionEnded({ id: "row", hostId: "a", kind: "attach", backend: "native", session: "work" });

    expect(listed(feed)).toEqual(["a/work"]);
  });
});

describe("[TC-PDWEB-604] a new tmux session with the ended one's id and name", () => {
  it("shows at once, told apart by when it was created", async () => {
    const feed = endedFeed(tmux("main", "$0", 100));

    await report(feed, host("a", tmux("main", "$0", 200)));

    expect(listed(feed)).toEqual(["a/main"]);
  });

  it("stays out under another name while the creation time is the ended one's", async () => {
    const feed = endedFeed(tmux("main", "$0", 100));

    await report(feed, host("a", tmux("renamed", "$0", 100)));

    expect(listed(feed)).toEqual([]);
  });

  it("is matched by id and name together when the agent reports no creation time", async () => {
    const same = endedFeed(tmux("main", "$0"));
    await report(same, host("a", tmux("main", "$0")));
    expect(listed(same)).toEqual([]);

    const renamed = endedFeed(tmux("main", "$0"));
    await report(renamed, host("a", tmux("other", "$0")));
    expect(listed(renamed)).toEqual(["a/other"]);

    const renumbered = endedFeed(tmux("main", "$0"));
    await report(renumbered, host("a", tmux("main", "$1")));
    expect(listed(renumbered)).toEqual(["a/main"]);
  });
});
