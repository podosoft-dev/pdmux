import type { APIRequestContext, APIResponse, Page } from "@playwright/test";
import { fetchRoute } from "./pdmux-route";

/**
 * Show the shell as if the server's `workflowsEnabled` switch were `on`, without writing it.
 *
 * The switch is server-wide and other work runs against the same stack, so a spec that turns it
 * must not depend on (or change) what it is. The shell reads it in its server load, which
 * Playwright cannot intercept, so this rewrites the load's result on its way to the page: in the
 * document's embedded data (a literal `workflowsEnabled:false`) and in a client navigation's
 * `__data.json` (devalue: the key points at an index, which may be shared, so a new value is
 * appended and the key repointed). The server itself is never asked to change anything.
 *
 * ⚠ NOT IN A SPEC THAT NEEDS A LIVE TERMINAL. A document served through `route.fulfill` has no
 * address, and Chromium then refuses the page's WebSockets to a local stack with
 * `net::ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS`: the terminal relay and Vite's own socket
 * alike, so a pane sits at "reconnecting" (this project's Chromium against `pdmux.localhost`,
 * 2026-12-14).
 */
export async function mockWorkflowsSwitch(page: Page, on: boolean): Promise<void> {
  await page.route(
    (url) => !url.pathname.startsWith("/api/") && !url.pathname.startsWith("/_app/") && !url.pathname.startsWith("/@") && (url.pathname.endsWith("__data.json") || !/\.[a-z0-9]+$/i.test(url.pathname)),
    async (route) => {
      const request = route.request();
      const data = request.url().includes("__data.json");
      if (!data && request.resourceType() !== "document") return route.fallback();
      const response = await fetchRoute(route);
      const body = await response.text();
      let rewritten = body;
      if (data) {
        try {
          const parsed = JSON.parse(body) as { nodes?: ({ type?: string; data?: unknown[] } | null)[] };
          for (const node of parsed.nodes ?? []) {
            const values = node?.data;
            const root = values?.[0];
            if (!values || !root || typeof root !== "object" || !("workflowsEnabled" in root)) continue;
            values.push(on);
            (root as Record<string, number>).workflowsEnabled = values.length - 1;
          }
          rewritten = JSON.stringify(parsed);
        } catch {
          // Not devalue JSON (an error page): pass it on unchanged.
        }
      } else {
        rewritten = body.replace(/workflowsEnabled:(true|false)/g, `workflowsEnabled:${on}`);
      }
      await route.fulfill({ response, body: rewritten });
    },
  );
}

export async function startAfterEnabling(
  request: APIRequestContext,
  workflowId: string,
  data: Record<string, unknown>,
): Promise<APIResponse> {
  // The server caches the switch for three seconds. Retry only an explicit refusal while it refreshes.
  const deadline = Date.now() + 5_000;
  const start = () => request.post(`/api/workflows/${workflowId}/runs`, { data });
  let started = await start();
  while (started.status() === 403 && Date.now() < deadline) {
    if ((await started.json()).error?.code !== "WORKFLOWS_DISABLED") break;
    await new Promise((resolve) => setTimeout(resolve, 250));
    started = await start();
  }
  return started;
}
