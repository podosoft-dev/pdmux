import type { HostVmView } from "../../src/lib/vm/types";
import type { HostView } from "../../src/lib/dashboard/types";

const query = new URLSearchParams(location.search);
export const HOST = "11111111-1111-4111-8111-111111111111";
/** Ten seconds after the last heartbeat, on one clock whatever the machine's says. */
export const NOW = Date.parse("2026-12-18T02:10:10Z");

/** A running machine pdmux created: every action a person can have, the two that lose work among them. */
const vm: HostVmView = {
  provider: { id: "p1", kind: "proxmox", name: "lab-cluster" },
  origin: "created",
  name: "build-01",
  location: "node-2",
  externalId: "9104",
  state: query.get("vm") === "hibernated" ? "hibernated" : "running",
  observedAt: "2026-12-18T02:10:00Z",
  operation: null,
  error: null,
  available: { start: query.get("vm") === "hibernated", hibernate: query.get("vm") !== "hibernated", shutdown: true, reboot: true, stop: true, reset: true, delete: true, enroll: true },
};

/**
 * `?usage`: what the hosts report of their AI CLIs. One has an account whose limits have all reset two days ago, one that was
 * measured and one whose limits nobody could read; the others have one of each.
 *
 * `?usage=old`: values of several ages. `build-01` and `laptop-lee` have one Claude account: the first has just sent the number an
 * idle session heard long ago, the second measured the week three hours ago. The clock of `lab-02` is three hours behind.
 */
const SEC = NOW / 1000;
const HOUR = 3600;
const told = query.has("usage");
/** More hosts than any screen holds; the last one never connected. */
const many = new URLSearchParams(location.search).has("many");
const reset = { provider: "codex", processes: 0, ts: SEC - 80 * HOUR, windows: [], resetAt: SEC - 50 * HOUR };
const measured = { provider: "gemini", processes: 2, ts: SEC - 60, windows: [{ key: "session", usedPct: 12, remainingPct: 88, resetsAt: SEC + HOUR }, { key: "weekly", usedPct: 60, remainingPct: 40, resetsAt: SEC + 90 * HOUR }] };
const unread = { provider: "claude", processes: 1, ts: SEC, windows: [] };
const old = query.get("usage") === "old";
const row = (provider: string, ago: number, windows: Record<string, number>, account?: string): object => ({
  provider, processes: 1, ts: SEC - ago, ...(account ? { account } : {}),
  windows: Object.entries(windows).map(([key, usedPct]) => ({ key, usedPct, remainingPct: 100 - usedPct, resetsAt: SEC + (key === "session" ? 2 : 40) * HOUR })),
});
export const PROVIDERS = told ? ["claude", "codex", "gemini"] : [];

/** What `GET /hosts` answers for one connected host with sessions, ports and a machine behind it. */
export const host = {
  id: HOST,
  ...(query.has("uploadedIcon") ? { iconMode: "upload", iconImageId: "22222222-2222-4222-8222-222222222222" } : {}),
  label: "build-01",
  address: "10.20.0.14",
  agentAddress: "10.20.0.14",
  description: "Builds and end-to-end runs",
  tags: ["ci"],
  sortOrder: 0,
  enabled: true,
  agentVersion: "0.1.54",
  latestAgentVersion: "0.1.54",
  agentVersionState: "current",
  lastUpdate: null,
  os: "linux",
  arch: "amd64",
  capabilities: ["terminal", "hooks"],
  lastSeenAt: "2026-12-18T02:10:05Z",
  online: true,
  connected: true,
  resource: null,
  sessions: [
    { name: "checkout-api", backend: "tmux", tmuxId: "$3", attached: 1 },
    { name: "fix-42-coupon", backend: "tmux", tmuxId: "$5", attached: 0 },
  ],
  usage: old ? [row("claude", 0, { session: 20, weekly: 63 }, "work"), row("codex", 74 * HOUR, { weekly: 60 }), row("gemini", 65 * 60, { session: 12, weekly: 60 })] : told ? [unread, reset, measured] : [],
  diagnostics: [{ code: "git.root_missing", message: "Configured git root is missing or not a checkout: /srv/old/very/long/path/that/no/longer/exists" }],
  services: [],
  gitRootCount: 2,
  listeners: [
    { port: 3000, process: "node", loopbackOnly: false },
    { port: 5432, process: "postgres", loopbackOnly: true },
    { port: 22, process: "sshd", loopbackOnly: false },
    { port: 51321, process: "node", loopbackOnly: true },
  ],
  vm,
} as unknown as HostView & { vm: HostVmView };

const beside = (label: string, usage: object[], over: object = {}): HostView => ({ ...host, id: label, label, vm: null, usage, ...over }) as unknown as HostView;
export const hosts: HostView[] = old
  ? [
      host,
      beside("laptop-lee", [row("claude", 3 * HOUR, { weekly: 82 }, "Work")]),
      beside("archive-box", [row("codex", 74 * HOUR, { weekly: 97 })]),
      beside("lab-02", [row("claude", 3 * HOUR + 60, { weekly: 45 }, "home")], { clockBehindMs: 3 * HOUR * 1000 }),
    ]
  : told ? [host, beside("laptop-lee", [reset]), beside("lab-02", [unread])]
    : many ? [host, ...Array.from({ length: 29 }, (_, i) => beside(`rack-${String(i + 1).padStart(2, "0")}`, [], i === 28 ? { lastSeenAt: null, online: false, connected: false } : {}))]
      : [host];

/** The shell these pages read, with no server behind it. */
const shell = {
  feed: { now: NOW, hosts, error: null, refresh: async (): Promise<void> => undefined, onCredentialsChanged: () => () => undefined },
  layout: { sidebarOpen: true, mode: "single", slots: [] },
  listFloating: false,
  notes: { of: () => undefined },
  toggleList: (): void => undefined,
  removeHost: async (): Promise<void> => undefined,
};
export const useShellState = (): typeof shell => shell;
