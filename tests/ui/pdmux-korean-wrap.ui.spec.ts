import type { APIRequestContext, Browser, Page } from "@playwright/test";
import { expect, test } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { text } from "../helpers/catalogue";

/**
 * Korean text on the page breaks between words, and the pages it reaches do not scroll sideways.
 *
 * - [TC-PDWEB-382] one rule on the root of every page, whatever its language (`app.extensions.css`): Korean words stay
 *   whole, also a Korean value on an English page, English breaks exactly as without the rule, a word too long for
 *   its box still breaks, an element with its own `break-all` keeps it, the terminal is left alone, and home, the
 *   workflow list, a run, a host and the settings fit 320 and 1440 without sideways scrolling.
 *
 * ⚠ EXCLUSIVE: the run page needs a run, and a run starts only with the server-wide `workflowsEnabled` flag on. The
 * test turns it on and puts back what it found.
 */

const LONG_NAME = "Draft the release notes and have them reviewed, a long workflow name";

async function createWorkflow(request: APIRequestContext): Promise<string> {
  const created = await request.post("/api/workflows", {
    data: { definition: { schema: "pdmux.workflow/v1", name: `${LONG_NAME} ${Date.now().toString(36).slice(-4)}`, inputs: [], nodes: [{ id: "start", type: "trigger.manual", config: {}, position: { x: 0, y: 0 } }], edges: [] } },
  });
  expect(created.status(), await created.text()).toBe(201);
  return ((await created.json()) as { id: string }).id;
}

async function startRun(request: APIRequestContext, workflowId: string): Promise<{ runId: string; hostId: string | null }> {
  // The server caches the switch for three seconds. Retry only an explicit refusal while it refreshes.
  const deadline = Date.now() + 5_000;
  const start = () => request.post(`/api/workflows/${workflowId}/runs`, { data: {} });
  let started = await start();
  while (started.status() === 403 && Date.now() < deadline) {
    if ((await started.json()).error?.code !== "WORKFLOWS_DISABLED") break;
    await new Promise((resolve) => setTimeout(resolve, 250));
    started = await start();
  }
  expect(started.ok(), await started.text()).toBe(true);
  const body = (await started.json()) as { run?: { id: string }; id?: string };
  const hosts = (await (await request.get("/api/hosts")).json()) as Array<{ id: string }>;
  return { runId: body.run?.id ?? body.id ?? "", hostId: hosts[0]?.id ?? null };
}

// A Korean sentence of the catalogue whose words are at most six syllables, so each fits a line of the box whole.
const KOREAN = text("ko", "workflows.runView.codes.KEYS_NO_EFFECT");
const ENGLISH = "Look at the host before you try the step again";
const LONG_WORD = `https://example.com/${"a".repeat(80)}`;

type Breaks = { starts: number[]; fits: boolean };

/**
 * Where the lines of a text start in a box 8em wide (16px type, so eight Korean syllables a line): the indexes of the
 * characters that begin a line, and whether the box holds the text without overflowing. Measured from the drawn
 * characters, not from the computed style, so it fails if anything else changes the breaking.
 */
async function breaks(page: Page, text: string, style = ""): Promise<Breaks> {
  return page.evaluate(
    ([content, extra]) => {
      const box = document.createElement("div");
      box.setAttribute("style", `width:8em;font-size:16px;${extra}`);
      box.textContent = content;
      document.body.append(box);
      const node = box.firstChild!;
      const range = document.createRange();
      const starts: number[] = [];
      let top = Number.NEGATIVE_INFINITY;
      for (let index = 0; index < content.length; index += 1) {
        if (content[index] === " ") continue;
        range.setStart(node, index);
        range.setEnd(node, index + 1);
        const rect = range.getClientRects()[0];
        if (rect && rect.top > top + 1) {
          starts.push(index);
          top = rect.top;
        }
      }
      const fits = box.scrollWidth <= box.clientWidth;
      box.remove();
      return { starts, fits };
    },
    [text, style] as const,
  );
}

/** Every line after the first starts right after a space: no word was cut. */
function wholeWords(text: string, measured: Breaks): boolean {
  return measured.starts.length > 1 && measured.starts.every((start) => start === 0 || text[start - 1] === " ");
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
    workflowId = await createWorkflow(request);
    const seed = await startRun(request, workflowId);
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
          if (path === "/") {
            const korean = await breaks(page, KOREAN);
            expect(wholeWords(KOREAN, korean), `${label}: Korean lines start at ${korean.starts.join(", ")}`).toBe(true);
            expect((await breaks(page, LONG_WORD)).fits, `${label}: a word longer than its box breaks`).toBe(true);
          }
        }
      } finally {
        await close();
      }
    }
    // The same rule on an English page: a Korean value in it keeps its words whole, English breaks as it would
    // without the rule, and a long address still fits its box.
    const { page, close } = await look(browser, baseURL, e2eState, 1440, 900);
    try {
      await page.context().addCookies([{ name: "locale", value: "en", url: baseURL! }]);
      await ready(page, "/workflows");
      expect(await page.evaluate(() => [document.documentElement.lang, getComputedStyle(document.body).wordBreak])).toEqual(["en", "keep-all"]);
      const korean = await breaks(page, KOREAN);
      expect(wholeWords(KOREAN, korean), `Korean on an English page: lines start at ${korean.starts.join(", ")}`).toBe(true);
      const english = await breaks(page, ENGLISH);
      expect(wholeWords(ENGLISH, english), `English: lines start at ${english.starts.join(", ")}`).toBe(true);
      expect(english.starts, "English breaks exactly as with the browser's own rule").toEqual((await breaks(page, ENGLISH, "word-break:normal;overflow-wrap:normal")).starts);
      expect((await breaks(page, LONG_WORD)).fits, "a word longer than its box breaks").toBe(true);
    } finally {
      await close();
    }
  } finally {
    if (workflowId) await request.delete(`/api/workflows/${workflowId}`);
    await request.put("/api/account/settings", { data: { workflowsEnabled: flagWas } });
  }
});
