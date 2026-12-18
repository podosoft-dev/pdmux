/**
 * The shared sessions are read with every host read and land in the same tick (`FleetFeed` `alongside`).
 * A host share taken back while one of its sessions stays shared at operate leaves `GET /hosts` without the
 * host and `GET /shares/sessions` with the session: read apart, the grid had a moment without the host, and
 * the working pane said "This host is not reachable".
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SharedSession } from "@pdmux/protocol/shares";
import type { HostView } from "../src/lib/dashboard/types";

vi.mock("../src/lib/dashboard/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/dashboard/api")>()),
  hostsApi: { list: vi.fn(), remove: vi.fn() },
}));

const { hostsApi } = await import("../src/lib/dashboard/api");
const { FleetFeed } = await import("../src/lib/dashboard/fleet-feed.svelte");
const { layoutHosts } = await import("../src/lib/dashboard/shell-state.svelte");

const SESSION = "11111111-2222-4333-8444-555555555555";
const host = { id: "h", label: "shared host", enabled: true, online: true, sessions: [], sharing: { origin: "team", share: { teamId: "t", teamName: "Red", level: "operate" } } } as unknown as HostView;
const session = { hostId: "h", hostLabel: "shared host", sessionKey: SESSION, name: "deploy", share: { teamId: "t", teamName: "Red", level: "operate" } } as SharedSession;

afterEach((): void => {
  vi.mocked(hostsApi.list).mockReset();
});

describe("[TC-PDTEAM-182] a working pane on a host whose share was taken back while its session stays shared", () => {
  it("[TC-PDTEAM-182] never has a moment without its host: both reads land together", async () => {
    let sessions: SharedSession[] = [];
    let answer!: (apply: () => void) => void;
    const alongside = (): Promise<() => void> => new Promise((resolve) => (answer = resolve));
    const feed = new FleetFeed({ initialHosts: [host], includeHistory: false, alongside });
    const seen: string[][] = [];
    const look = (): void => { seen.push(layoutHosts(feed.hosts, sessions).map((entry) => entry.id)); };

    vi.mocked(hostsApi.list).mockResolvedValueOnce([]);
    const reading = feed.refresh();
    for (let turn = 0; turn < 5; turn += 1) { await Promise.resolve(); look(); }
    // The host list has answered; it waits for the shared sessions.
    expect(feed.hosts.map((entry) => entry.id)).toEqual(["h"]);
    answer(() => { sessions = [session]; });
    await reading;
    look();
    expect(feed.hosts).toEqual([]);
    expect(seen.every((ids) => ids.includes("h"))).toBe(true);
  });

  it("[TC-PDTEAM-182] a failed shared-session read still lands the host list", async () => {
    let failed = false;
    const feed = new FleetFeed({ initialHosts: [host], includeHistory: false, alongside: async () => () => { failed = true; } });
    vi.mocked(hostsApi.list).mockResolvedValueOnce([]);
    await feed.refresh();
    expect([feed.hosts, failed]).toEqual([[], true]);
  });
});
