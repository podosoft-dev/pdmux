import type { Page } from "@playwright/test";

/** What the pages ask for when they open. A request none of these answers gets 404, and the spec says which. */
const HOST = "11111111-1111-4111-8111-111111111111";
const FLEET = { heartbeatSec: 5, gitIntervalSec: 120, gitRoots: ["/srv"], gitLimit: 200, gitDetailBudget: 20, usageProviders: ["claude", "codex"], usageIntervalSec: 300, probeTimeoutMs: 2000, statusFileCap: 500, bodyMaxChars: 4000, terminalBufferBytes: 262144, metricStepSec: 30, metricRetentionDays: 30 };
export const PROVIDER = {
  id: "p1", kind: "proxmox", name: "lab-cluster", baseUrl: "https://pve.example.com:8006", tokenId: "pdmux@pve!vm-provider", caFingerprint: null,
  defaults: { node: null, template: null, storage: null, pool: null, vmidMin: 9100, vmidMax: 9199, cores: 4, memoryMb: 8192, diskGb: 60, fullClone: false },
  sleepRequiresTag: null, backupBeforeSleep: null, enrollUrl: null, lastTestedAt: "2026-12-18T01:00:00Z", lastErrorCode: null, machineCount: 2, confirmed: true, settingsKey: "a".repeat(64),
};
const ANSWERS: Record<string, unknown> = {
  "GET /desktop/status": { local: true, connected: false, serverUrl: null },
  "GET /desktop/agents": { version: "0.1.54", artifacts: [] },
  "GET /fleet/settings": FLEET,
  "GET /fleet/scope": { personal: false, canManage: true },
  "GET /hosts": [],
  "GET /account/mcp-tokens": [],
  "GET /account/mcp-tokens/policy": { ceiling: "operate", tiers: ["read", "operate"], expiryDays: [30, 90] },
  "GET /account/api-key-permissions": { enabled: true, mayGive: true, days: [1, 7, 30, 90], permissions: [], keys: [] },
  "GET /ai-programs": { programs: [], catalog: [] },
  "GET /ais": { ais: [] },
  "GET /ai-cli-installs": { installs: [], removing: [] },
  "GET /http-connections": { connections: [] },
  "GET /host-credentials": { credentials: [], withdrawing: [] },
  "GET /integrations/cloudflare": null,
  "GET /vm/provider-kinds": ["proxmox"],
  "GET /vm/providers": [PROVIDER],
  "GET /shares": { shares: [], canManage: true },
  "GET /shares/mine": { shares: [] },
  "GET /shares/resources": { hosts: [{ id: HOST, label: "build-01" }], workflows: [{ id: "w1", name: "Nightly checks" }] },
  "GET /shares/sessions": { sessions: [] },
};

/** One checkout with an answer from its remote that is ahead of it. */
const SHA = { head: "a".repeat(40), remote: "b".repeat(40) };
const REPO = {
  id: "r1", hostId: HOST, path: "/srv/checkout-api", name: "checkout-api", headBranch: "main", headSha: SHA.head, detached: false, ahead: 0, behind: 0, dirtyCount: 0, dirtySubmodules: 0, truncated: false, limit: 200,
  pendingDetails: 0, hasWorkingDiff: false, lastSnapshotAt: "2026-12-18T02:09:00Z", error: null, remoteRefs: [{ name: "main", sha: SHA.remote, kind: "branch" }], remoteCheckedAt: "2026-12-18T02:09:30Z", remoteError: null,
};
Object.assign(ANSWERS, {
  [`GET /hosts/${HOST}/repos`]: [REPO],
  [`GET /hosts/${HOST}/mcp-keys`]: [],
  [`GET /hosts/${HOST}/repos/r1`]: {
    repo: REPO,
    refs: [{ id: "f1", repoId: "r1", name: "main", kind: "local", sha: SHA.head, upstream: "origin/main", ahead: 0, behind: 0, gone: false }],
    commits: [{ sha: SHA.head, parents: [], refs: ["main"], author: "Lee", date: "2026-12-18T01:00:00Z", subject: "feat: add coupons", hasDetail: false }],
  },
  [`GET /hosts/${HOST}/repos/r1/working-diff`]: { available: false, detail: null, pending: 0 },
});

/** Answers `/api`, and returns the requests nothing here knows. */
export async function serve(page: Page, more: Record<string, unknown> = {}): Promise<string[]> {
  const unknown: string[] = [];
  const answers = { ...ANSWERS, ...more };
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const key = `${request.method()} ${new URL(request.url()).pathname.replace(/^\/api/, "")}`;
    if (key in answers) return route.fulfill({ json: answers[key] });
    unknown.push(key);
    return route.fulfill({ status: 404, json: { error: { code: "NOT_FOUND", message: "" } } });
  });
  return unknown;
}
