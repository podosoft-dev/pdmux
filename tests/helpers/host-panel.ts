import { test, type APIRequestContext, type Page } from "@playwright/test";
import { mockHost, type MockHost } from "./fleet";
import { writeLayout, type SavedLayout } from "./pdmux-layout";

/** The host panel's fleet (`pdmux-host-panel.*.spec.ts`): one host with every figure, and its neighbours. */
const now = (): number => Math.floor(Date.now() / 1000);
const resource = (cpuPct: number, memPct: number, swapPct: number, diskPct: number): MockHost => ({
  cpuPct, memPct, swapPct, diskPct,
  memUsedBytes: null, memTotalBytes: null, diskUsedBytes: null, diskTotalBytes: null,
  swapUsedBytes: null, swapTotalBytes: null, load1: null, uptimeSec: null,
});
export const BUILD = mockHost("panel-build", {
  sortOrder: 0,
  resource: resource(17.4, 32.6, 4, 61),
  usage: [{ provider: "claude", processes: 1, ts: now(), windows: [
    { key: "session", usedPct: 42, remainingPct: 58, resetsAt: now() + 3600 },
    { key: "weekly", usedPct: 18, remainingPct: 82, resetsAt: now() + 86_400 },
  ] }],
});
export const WEB = mockHost("panel-web", {
  sortOrder: 1,
  agentVersion: "1.5.0",
  agentVersionState: "current",
  resource: resource(71, 55, 0, 40),
});
export const DOWN = mockHost("panel-down", { sortOrder: 2, online: false, connected: false, lastSeenAt: new Date(Date.now() - 3_600_000).toISOString() });
export const FILLERS = Array.from({ length: 14 }, (_, index) => mockHost(`panel-fill-${String(index).padStart(2, "0")}`, { sortOrder: 10 + index }));

/**
 * Two panes of BUILD, the first focused: what the panel follows unless a host is clicked.
 * Attached to a session that does not exist, so a host that happens to be online is never
 * asked to start anything.
 */
const GRID = () => ({
  mode: "split2",
  slots: [
    { id: "s0", hostId: BUILD.id, kind: "attach", session: "pdmux-host-panel-spec" },
    { id: "s1", hostId: BUILD.id, kind: "attach", session: "pdmux-host-panel-spec" },
  ],
  focusId: "s0",
  zoomId: null,
});

/**
 * The fleet is mocked in the browser; the layout is read by the server while it renders, so
 * it is seeded through the API like the other grid specs do, and put back after each test.
 */
export async function withFleet(page: Page, request: APIRequestContext, saved: SavedLayout | null, options: { fillers?: boolean; layout?: Record<string, unknown> } = {}): Promise<void> {
  // The server renders the grid against the real fleet and drops panes of hosts it does not
  // know, so the focused host borrows the id of one this account has; the browser sees the mock.
  const real = (await (await request.get("/api/hosts")).json()) as { id: string }[];
  test.skip(real.length === 0, "needs one host in this account's fleet for the grid's panes");
  BUILD.id = real[0]!.id;
  const hosts = [BUILD, WEB, DOWN, ...(options.fillers ? FILLERS : [])];
  await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: hosts satisfies MockHost[] }) : route.fallback()));
  await page.route(/\/api\/hosts\/[^/]+\/metrics/, (route) => {
    const end = now();
    const t = Array.from({ length: 30 }, (_, index) => end - (29 - index) * 60);
    const wave = (base: number) => t.map((_, index) => Math.max(0, Math.min(100, base + 12 * Math.sin(index / 3))));
    const hostId = decodeURIComponent(new URL(route.request().url()).pathname.split("/")[3] ?? "");
    route.fulfill({ json: { hostId, t, cpu: wave(20), mem: wave(35), disk: wave(60), swap: wave(4), step: 60, window: 3600, latest: null } });
  });
  await writeLayout(request, { name: saved?.name ?? "default", isDefault: true, payload: { ...(saved?.payload ?? {}), ...GRID(), ...options.layout } });
}
