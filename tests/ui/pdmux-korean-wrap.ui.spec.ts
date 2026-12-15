import type { APIRequestContext, Browser } from "@playwright/test";
import { expect, test } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";

/**
 * Korean text on the page breaks between words, and the pages it reaches do not scroll sideways.
 *
 * - [TC-PDWEB-382] one rule on the root of a Korean page (`app.extensions.css`): Korean words stay whole, a word too
 *   long for its box still breaks, an element with its own `break-all` keeps it, the terminal is left alone, and
 *   home, the workflow list, a run, a host and the settings fit 320 and 1440 without sideways scrolling.
 *
 * ⚠ EXCLUSIVE: the run page needs a run, and a run starts only with the server-wide `workflowsEnabled` flag on. The
 * test turns it on and puts back what it found.
 */

const LONG_NAME = "Draft the release notes and have them reviewed, a long workflow name";

async function made(request: APIRequestContext): Promise<{ workflowId: string; runId: string; hostId: string | null }> {
  const created = await request.post("/api/workflows", {
    data: { definition: { schema: "pdmux.workflow/v1", name: `${LONG_NAME} ${Date.now().toString(36).slice(-4)}`, inputs: [], nodes: [{ id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } }], edges: [] } },
  });
  expect(created.status(), await created.text()).toBe(201);
  const workflowId = ((await created.json()) as { id: string }).id;
  const started = await request.post(`/api/workflows/${workflowId}/runs`, { data: {} });
  expect(started.ok(), await started.text()).toBe(true);
  const body = (await started.json()) as { run?: { id: string }; id?: string };
  const hosts = (await (await request.get("/api/hosts")).json()) as Array<{ id: string }>;
  return { workflowId, runId: body.run?.id ?? body.id ?? "", hostId: hosts[0]?.id ?? null };
}

async function look(browser: Browser, baseURL: string | undefined, e2eState: string, width: number, height: number) {
  const context = await browser.newContext({ baseURL, storageState: e2eState, viewport: { width, height } });
  await context.addCookies([{ name: "locale", value: "ko", url: baseURL! }]);
  return { page: await context.newPage(), close: () => context.close() };
}

test("[TC-PDWEB-382] Korean breaks between words, by one rule, and the pages fit 320 and 1440", { tag: "@exclusive" }, async ({ browser, baseURL, e2eState, request }) => {
  test.setTimeout(120_000);
  const capabilities = (await (await request.get("/api/account/capabilities")).json()) as { appFlags?: { workflowsEnabled?: boolean } };
  const flagWas = capabilities.appFlags?.workflowsEnabled ?? false;
  let workflowId: string | null = null;
  try {
    expect((await request.put("/api/account/settings", { data: { workflowsEnabled: true } })).ok()).toBe(true);
    const seed = await made(request);
    workflowId = seed.workflowId;
    expect(seed.runId).not.toBe("");
    const pages = ["/", "/workflows", `/workflows/runs/${seed.runId}`, ...(seed.hostId ? [`/hosts/${seed.hostId}`] : []), "/settings"];
    for (const [width, height] of [[320, 568], [1440, 900]] as const) {
      const { page, close } = await look(browser, baseURL, e2eState, width, height);
      try {
        for (const path of pages) {
          await ready(page, path);
          const label = `${path} at ${width}`;
          const read = await page.evaluate(() => {
            const root = document.documentElement;
            // Probes for what the rule must leave alone: code with its own `break-all`, and the terminal.
            const own = document.createElement("code");
            own.className = "break-all";
            own.innerHTML = "<span>0123456789abcdef</span>";
            const terminal = document.createElement("div");
            terminal.className = "xterm";
            document.body.append(own, terminal);
            const style = (element: Element) => getComputedStyle(element);
            const result = {
              lang: root.lang,
              body: [style(document.body).wordBreak, style(document.body).overflowWrap],
              own: [style(own).wordBreak, style(own.firstElementChild!).wordBreak],
              terminal: [style(terminal).wordBreak, style(terminal).overflowWrap],
              sideways: root.scrollWidth - root.clientWidth,
            };
            own.remove();
            terminal.remove();
            return result;
          });
          expect(read.lang, label).toBe("ko");
          expect(read.body, `${label}: Korean words stay whole, a long word still breaks`).toEqual(["keep-all", "anywhere"]);
          expect(read.own, `${label}: an element's own break-all is kept, inside it too`).toEqual(["break-all", "break-all"]);
          expect(read.terminal, `${label}: the terminal is not reflowed`).toEqual(["normal", "normal"]);
          expect(read.sideways, `${label}: the page scrolls sideways`).toBeLessThanOrEqual(0);
        }
      } finally {
        await close();
      }
    }
    // The English page keeps the browser's own breaking.
    const { page, close } = await look(browser, baseURL, e2eState, 1440, 900);
    try {
      await page.context().addCookies([{ name: "locale", value: "en", url: baseURL! }]);
      await ready(page, "/workflows");
      expect(await page.evaluate(() => [document.documentElement.lang, getComputedStyle(document.body).wordBreak])).toEqual(["en", "normal"]);
    } finally {
      await close();
    }
  } finally {
    if (workflowId) await request.delete(`/api/workflows/${workflowId}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
});
