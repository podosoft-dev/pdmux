import { type Page } from "@playwright/test";
import { mockHost, type MockHost } from "./fleet";

/** The mocked fleet of the host-hooks specs (issue #65): the real agents report whatever their own home holds. */
export const NAME = "hooks-build-runner-eu-central-1-ephemeral-gpu-0042-internal";

export const BEHIND = {
  checkedAt: Math.floor(Date.now() / 1000),
  // The agent's own file, as the agent reports it (0.1.51 and later): the card's command starts with it.
  bin: "/opt/pdmux/bin/pdmux-agent",
  programs: [
    { id: "claude", state: "partial", found: 8, expected: 10, version: "2.1.346", reason: "edited" },
    { id: "codex", state: "absent", found: 0, expected: 8, version: "0.175.0" },
    { id: "opencode", state: "installed", version: "1.19.6" },
  ],
};
export const OK = { checkedAt: BEHIND.checkedAt, programs: [{ id: "claude", state: "installed", found: 10, expected: 10, version: "2.1.346" }] };

export const behind = mockHost(NAME, { agentVersion: "0.1.51", hookState: BEHIND, aiPrograms: null });
export const installed = mockHost("hooks-ok", { hookState: OK, aiPrograms: null });
export const unknown = mockHost("hooks-unknown", { hookState: null });
export const never = mockHost("hooks-never", { lastSeenAt: null, online: false, connected: false, agentVersion: null, agentVersionState: "unknown", hookState: BEHIND });
export const away = mockHost("hooks-away", { online: false, connected: false, hookState: BEHIND });

export async function fleet(page: Page, hosts: MockHost[]): Promise<void> {
  await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: hosts }) : route.fallback()));
  for (const host of hosts) {
    await page.route(`**/api/hosts/${String(host.id)}**`, (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path.endsWith(`/hosts/${String(host.id)}`) ? host : [] });
    });
  }
}
