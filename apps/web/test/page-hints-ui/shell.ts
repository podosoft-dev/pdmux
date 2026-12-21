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
 */
const SEC = NOW / 1000;
const HOUR = 3600;
const told = query.has("usage");
const reset = { provider: "codex", processes: 0, ts: SEC - 80 * HOUR, windows: [], resetAt: SEC - 50 * HOUR };
const measured = { provider: "gemini", processes: 2, ts: SEC - 60, windows: [{ key: "session", usedPct: 12, remainingPct: 88, resetsAt: SEC + HOUR }, { key: "weekly", usedPct: 60, remainingPct: 40, resetsAt: SEC + 90 * HOUR }] };
const unread = { provider: "claude", processes: 1, ts: SEC, windows: [] };
export const PROVIDERS = told ? ["claude", "codex", "gemini"] : [];

/** What `GET /hosts` answers for one connected host with sessions, ports and a machine behind it. */
export const host = {
  id: HOST,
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
  usage: told ? [unread, reset, measured] : [],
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

const beside = (label: string, usage: object[]): HostView => ({ ...host, id: label, label, vm: null, usage }) as unknown as HostView;
export const hosts: HostView[] = told ? [host, beside("laptop-lee", [reset]), beside("lab-02", [unread])] : [host];

/** The shell these pages read, with no server behind it. */
const shell = {
  feed: { now: NOW, hosts, error: null, refresh: async (): Promise<void> => undefined },
  layout: { sidebarOpen: true, mode: "single", slots: [] },
  listFloating: false,
  notes: { of: () => undefined },
  toggleList: (): void => undefined,
  removeHost: async (): Promise<void> => undefined,
};
export const useShellState = (): typeof shell => shell;
