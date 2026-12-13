import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { expect, workerSession } from "./pdmux-test";
import { readLayout, writeLayout, type SavedLayout } from "./pdmux-layout";
import { ready } from "./hydration";
import { showPhoneView } from "./shell";

/**
 * File links in a live terminal: a pane on this worker's own session prints paths of real files,
 * and the app is asked which of them are files.
 *
 * ⚠ THE QUESTION IS MOCKED BY DEFAULT. The route that answers it (`GET /api/hosts/:id/files/resolve`)
 * is built in parallel with the web half; until it is on the stack a spec answers in the route's
 * exact shape, mapping each printed path to the file the shell created. Set
 * `PDMUX_FILE_LINKS_REAL=1` to let the real route answer. The files themselves, their content and
 * their bytes are always real: the shell writes them and the content routes read them.
 */
export const REAL_RESOLVE = process.env.PDMUX_FILE_LINKS_REAL === "1";

export interface HostRow {
  id: string;
  online: boolean;
  enabled: boolean;
  capabilities?: string[];
  terminal?: { nativeSessions: boolean };
}

/** A host the shell can type into and whose files the app can read. */
export async function filesHost(request: APIRequestContext): Promise<HostRow | null> {
  const response = await request.get("/api/hosts");
  if (!response.ok()) return null;
  const hosts = (await response.json()) as HostRow[];
  return hosts.find((host) => host.online && host.enabled && host.capabilities?.includes("files")) ?? null;
}

/** The fixture directory under the host's home, one per worker. */
export function fixtureDir(): string {
  return `${workerSession("pdmux-links")}`;
}

/** UTF-8 bytes of a two-syllable Korean name, so neither this file nor the typed line holds Hangul. */
const KOREAN_BYTES = "\\xeb\\xa9\\x94\\xeb\\xaa\\xa8";
export const KOREAN_NAME = `${String.fromCodePoint(0xba54, 0xbaa8)}.txt`;
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAIAAABvFaqvAAAAH0lEQVR42mM4YaNBFcQwatCoQaMGjRo0atCoQQNvEAC6QaMfqqIwIgAAAABJRU5ErkJggg==";

/** What the shell prints, one path per line, in this order. */
export const PRINTED = {
  code: "src/app.ts:96",
  markdown: "README.md",
  korean: KOREAN_NAME,
  image: "logo.png",
  missing: "missing-file.ts",
  gone: "gone.ts",
  locked: "locked.ts",
} as const;

/**
 * The resolve route, answered the way its contract says: `{ entries: [{ path, file }] }` in the
 * order asked, `file` home-relative or `null`. Returns the questions it was asked and the session
 * reference each named (the route refuses a session NAME: `sessionId` or `tmuxId` only).
 */
export async function mockResolve(page: Page): Promise<string[][] & { sessions: string[] }> {
  const asked = Object.assign([] as string[][], { sessions: [] as string[] });
  if (REAL_RESOLVE) return asked;
  const dir = fixtureDir();
  await page.route(/\/api\/hosts\/[^/]+\/files\/resolve\?/, (route) => {
    const query = new URL(route.request().url()).searchParams;
    const paths = query.getAll("path");
    asked.push(paths);
    asked.sessions.push(query.get("session") ?? "");
    const entries = paths.map((path) => {
      if (path.includes("missing-file")) return { path, file: null };
      const at = path.indexOf(`${dir}/`);
      if (at >= 0) return { path, file: path.slice(at) };
      return { path, file: path.startsWith("/") ? null : `${dir}/${path}` };
    });
    return route.fulfill({ json: { entries } });
  });
  return asked;
}

/**
 * Put one pane on this worker's own session and have its shell write the fixture files and print
 * their paths. ⚠ ONLY THIS WORKER'S SESSION IS TYPED INTO: the host's other sessions are people's.
 */
export async function printPaths(page: Page, request: APIRequestContext, host: HostRow, phone = false): Promise<{ saved: SavedLayout | null; surface: Locator }> {
  const saved = await readLayout(request);
  const own = workerSession();
  const slot = host.terminal?.nativeSessions
    ? { id: "links", hostId: host.id, kind: "new", session: own, backend: "native", intent: "ensure" }
    : { id: "links", hostId: host.id, kind: "new", session: own };
  await writeLayout(request, {
    name: saved?.name ?? "default",
    isDefault: true,
    payload: { ...(saved?.payload ?? {}), mode: "split4", page: 0, slots: [slot], focusId: "links", zoomId: "links", filesOpen: false },
  });
  await ready(page, "/terminals");
  if (phone) await showPhoneView(page, "terminal");
  const pane = page.locator("[data-pdmux-pane]:not([hidden])").first();
  const surface = pane.locator("[data-pdmux-surface]");
  await expect(surface.locator(".xterm-rows")).toBeVisible({ timeout: 30_000 });
  await writeFixture(page, surface, phone);
  return { saved, surface };
}

/**
 * The pane in a detached terminal window (`/terminal?…`) attached to this worker's own session.
 * ⚠ ATTACH, NOT NEW: the window's `new` is strict and the earlier tests of the file made the
 * session (SESSION_EXISTS), so run the whole file, as with every serial pdmux spec.
 */
export async function printPathsDetached(page: Page, host: HostRow): Promise<Locator> {
  const query = new URLSearchParams({ host: host.id, kind: "attach", session: workerSession() });
  if (host.terminal?.nativeSessions) query.set("backend", "native");
  await ready(page, `/terminal?${query}`);
  const surface = page.locator("[data-pdmux-surface]").first();
  await expect(surface.locator(".xterm-rows")).toBeVisible({ timeout: 30_000 });
  await writeFixture(page, surface, false);
  return surface;
}

/** Focus the pane, then have its shell write the fixture files and print their paths. */
async function writeFixture(page: Page, surface: Locator, phone: boolean): Promise<void> {
  if (phone) await surface.tap();
  else await surface.click();
  await expect.poll(() => page.evaluate(() => document.activeElement?.className ?? ""), { timeout: 10_000 }).toContain("xterm-helper-textarea");

  const dir = fixtureDir();
  const make = [
    `cd ~ && rm -rf ${dir} && mkdir -p ${dir}/src`,
    `for i in $(seq 1 120); do echo "export const line$i = $i;"; done > ${dir}/src/app.ts`,
    `printf '# Linked notes\\n\\nSome **bold** words.\\n\\n- one\\n- two\\n' > ${dir}/README.md`,
    `echo plain-text-body > "${dir}/$(printf '${KOREAN_BYTES}').txt"`,
    `echo ${PNG} | base64 -d > ${dir}/logo.png`,
    `echo secret > ${dir}/locked.ts && chmod 000 ${dir}/locked.ts`,
    `cd ${dir}`,
  ].join(" && ");
  // Relative to the session's directory, except two absolute ones.
  const print = [
    `printf '%s\\n' ${PRINTED.code} "$HOME/${dir}/${PRINTED.markdown}" "$(printf '${KOREAN_BYTES}').txt"`,
    `${PRINTED.image} ${PRINTED.missing} "$HOME/${dir}/${PRINTED.gone}" ${PRINTED.locked}`,
  ].join(" ");
  await page.keyboard.type(`${make} && clear && ${print}`);
  await page.keyboard.press("Enter");
  await expect.poll(() => surface.innerText(), { timeout: 20_000 }).toContain(PRINTED.locked);
}

/** The centre of the middle character of `needle` on screen, read from the DOM renderer's rows. */
export async function textPoint(surface: Locator, needle: string): Promise<{ x: number; y: number }> {
  const point = await surface.evaluate((root, text) => {
    for (const row of root.querySelectorAll(".xterm-rows > div")) {
      const nodes: { node: Text; start: number }[] = [];
      let whole = "";
      const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        nodes.push({ node: node as Text, start: whole.length });
        whole += node.textContent ?? "";
      }
      const at = whole.replace(/ /g, " ").indexOf(text);
      if (at < 0) continue;
      const middle = at + Math.floor(text.length / 2);
      const hit = [...nodes].reverse().find((entry) => entry.start <= middle);
      if (!hit) continue;
      const range = document.createRange();
      range.setStart(hit.node, middle - hit.start);
      range.setEnd(hit.node, middle - hit.start + 1);
      const rect = range.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }
    return null;
  }, needle);
  expect(point, `"${needle}" is on screen`).not.toBeNull();
  return point as { x: number; y: number };
}

/** Whether the renderer draws `needle` underlined (xterm's link decoration is an inline style). */
export async function underlined(surface: Locator, needle: string): Promise<boolean> {
  return surface.evaluate((root, text) => {
    const marked = [...root.querySelectorAll<HTMLElement>(".xterm-rows span")]
      .filter((span) => span.style.textDecoration.includes("underline"))
      .map((span) => span.textContent ?? "")
      .join("");
    return marked.replace(/ /g, " ").includes(text);
  }, needle);
}

/** Rest the pointer on a printed path until it is a link, then click it. */
export async function clickLink(page: Page, surface: Locator, needle: string): Promise<void> {
  const point = await textPoint(surface, needle);
  await page.mouse.move(point.x - 30, point.y);
  await page.mouse.move(point.x, point.y, { steps: 3 });
  await expect.poll(() => underlined(surface, needle), { timeout: 10_000 }).toBe(true);
  await page.mouse.click(point.x, point.y);
}
