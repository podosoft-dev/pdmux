import { existsSync, realpathSync } from "node:fs";
import { posix } from "node:path";
import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { expect, workerSession } from "./pdmux-test";
import { readLayout, writeLayout, type SavedLayout } from "./pdmux-layout";
import { ready } from "./pdmux-hydration";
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

/** The files `writeFixture` makes, relative to the fixture folder. */
const FIXTURE_FILES = new Set(["src/app.ts", "README.md", `${String.fromCodePoint(0xba54, 0xbaa8)}.txt`, "logo.png", "gone.ts", "locked.ts"]);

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

/** What the mock was asked, and the files the shell has broken since the fixture was written. */
export type ResolveMock = string[][] & {
  /** The session reference of each question (the route refuses a session NAME: `sessionId` or `tmuxId` only). */
  sessions: string[];
  /** Names (in the fixture folder) that are missing or unreadable right now; the route answers `null` for them. */
  broken: Set<string>;
};

/**
 * The home-relative name a host reads a printed path as, by the agent's own rules
 * (`agent/internal/fs/resolve.go`): `~/` is the home and `~` alone or `~user` is nothing; an absolute
 * path is cleaned (`..` and `//` resolved); a relative one is read from the session's folder; the
 * result must stay inside the home, by name, in any of its spellings (`homes`: the home and, when it
 * differs, the home with its symlinks resolved). `null` when the rules refuse it. Whether the name is
 * a file is the caller's question.
 *
 * ⚠ NO OTHER SHORTCUT. The link layer once asked about rows put together ("src/app.ts:96" and the
 * next row's absolute path as one spelling), and a mock that took any path holding the fixture folder
 * confirmed those: a click opened the wrong file and the spec passed (TC-PDFILE-050, 2026-12-14). The
 * opposite mistake hides links: `./src/app.ts`, `~/<folder>/README.md` and `src/../README.md` are
 * files on a host.
 */
export function homeNameOf(path: string, homes: readonly string[], cwd: string): string | null {
  const home = homes[0];
  if (!home || !path || path.includes("\0") || path === "~") return null;
  let target: string;
  if (path.startsWith("~/")) target = posix.join(home, path.slice(2));
  else if (path.startsWith("~")) return null;
  else if (path.startsWith("/")) target = posix.normalize(path);
  else target = posix.join(cwd, path);
  for (const spelling of homes) {
    const name = posix.relative(spelling, target);
    if (!name || name === ".." || name.startsWith("../") || posix.isAbsolute(name)) continue;
    // The agent refuses a name its file routes would rewrite (surrounding spaces, a leading `~`).
    return name !== name.trim() || name.startsWith("~") ? null : name;
  }
  return null;
}

/**
 * The resolve route, answered the way it really answers: `{ entries: [{ path, file }] }` in the
 * order asked, `file` home-relative or `null`, read by `homeNameOf` with the fixture folder as the
 * session's folder (the shell `cd`s there before it prints).
 *
 * Whether a name is a file: a fixture file is one unless the spec broke it; any other name is looked
 * up in its folder's listing on the host (the files route), so a real file outside the fixture is a
 * file here as it is on the host. The home's spellings are the one the files route reports and, when
 * this runner sees that folder on its own disk (the host is this machine), its resolved spelling.
 *
 * ⚠ WHERE IT STILL DIFFERS FROM THE HOST, AND WHY IT IS LEFT. A name listed as a symlink is `null`
 * here (the host follows it inside the home; the listing does not say what it points at), a name
 * outside the fixture that cannot be read is a file here (the listing reports the mode, but `0` also
 * means "not reported"), and on a host that is another machine the resolved spelling of its home is
 * unknown (no route reports it), so an absolute path printed in that spelling is `null` here. None of
 * them is printed by the fixture.
 *
 * ⚠ `null` FOR A FILE THAT IS MISSING OR CANNOT BE READ AT THAT MOMENT. Measured on the joined
 * stack (real route, agent 0.1.46, 2026-12-13): a printed path whose file had been removed or made
 * unreadable was never confirmed, so it was never a link. An earlier mock confirmed both, and the
 * spec passed against it while failing against the route. So the spec breaks a file only AFTER its
 * link was confirmed (`breakFile`), as it happens to a person, and tells this mock which.
 */
export async function mockResolve(page: Page): Promise<ResolveMock> {
  const asked: ResolveMock = Object.assign([] as string[][], { sessions: [] as string[], broken: new Set<string>() });
  if (REAL_RESOLVE) {
    // The real route answers; say what it answered, so a mock can be made to match it.
    page.on("response", async (response) => {
      if (!/\/api\/hosts\/[^/]+\/files\/resolve\?/.test(response.url())) return;
      const query = new URL(response.url()).searchParams;
      asked.push(query.getAll("path"));
      asked.sessions.push(query.get("session") ?? "");
      const body = (await response.json().catch(() => null)) as { entries?: { path: string; file: string | null }[] } | null;
      for (const entry of body?.entries ?? []) console.log(`[resolve real] ${JSON.stringify(entry.path)} -> ${JSON.stringify(entry.file)}`);
    });
    return asked;
  }
  const dir = fixtureDir();
  // The host's home, as its files route reports it: the absolute paths the shell prints start with it.
  // Kept only once known: a host that did not answer in time reports an empty home, and the real
  // route answers `null` for every path then, so this one does too and asks again next time.
  const homes = new Map<string, string[]>();
  const homesOf = async (hostId: string): Promise<string[]> => {
    const known = homes.get(hostId);
    if (known) return known;
    const response = await page.request.get(`/api/hosts/${hostId}/files?path=`);
    const body = (await response.json().catch(() => null)) as { home?: string } | null;
    const home = body?.home ?? "";
    if (!home) {
      console.log(`[resolve mock] host ${hostId} named no home (HTTP ${response.status()}); answering null`);
      return [];
    }
    const spellings = [posix.normalize(home)];
    if (existsSync(posix.join(home, dir))) {
      const real = realpathSync(home);
      if (real !== spellings[0]) spellings.push(real);
    }
    homes.set(hostId, spellings);
    return spellings;
  };
  const isFile = async (hostId: string, name: string): Promise<boolean> => {
    const fixture = name.startsWith(`${dir}/`) ? name.slice(dir.length + 1) : null;
    if (fixture !== null && FIXTURE_FILES.has(fixture)) return !asked.broken.has(fixture);
    const slash = name.lastIndexOf("/");
    const response = await page.request.get(`/api/hosts/${hostId}/files?path=${encodeURIComponent(slash < 0 ? "" : name.slice(0, slash))}`);
    const body = (await response.json().catch(() => null)) as { entries?: { name: string; dir?: boolean; symlink?: boolean }[] } | null;
    const entry = body?.entries?.find((one) => one.name === name.slice(slash + 1));
    return Boolean(entry && !entry.dir && !entry.symlink);
  };
  await page.route(/\/api\/hosts\/[^/]+\/files\/resolve\?/, async (route) => {
    const url = new URL(route.request().url());
    const query = url.searchParams;
    const paths = query.getAll("path");
    asked.push(paths);
    asked.sessions.push(query.get("session") ?? "");
    const hostId = url.pathname.split("/")[3] ?? "";
    const spellings = await homesOf(hostId);
    const entries = await Promise.all(paths.map(async (path) => {
      const name = spellings.length > 0 ? homeNameOf(path, spellings, posix.join(spellings[0] ?? "", dir)) : null;
      return { path, file: name && (await isFile(hostId, name)) ? name : null };
    }));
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

/**
 * Close the file viewer if it is open, and only then.
 *
 * ⚠ AN ESCAPE THE TERMINAL GETS IS TYPED INTO THE WORKER'S SHELL, and the shell outlives the test.
 * Readline holds a lone ESC as the start of a Meta key, so the next test's first key completes it:
 * `[TC-PDFILE-054]` pressed Escape in its `finally` after the viewer had closed, and the phone spec
 * that ran next in the same session typed `cd ~ && …`, which readline read as `ESC c`
 * (capitalize-word) and `d ~ && …` (2026-12-13 full run). An Escape that closes the viewer does not
 * reach the terminal; one pressed after it does.
 */
export async function closeViewer(page: Page): Promise<void> {
  if (await page.getByTestId("file-viewer").isVisible().catch(() => false)) {
    await page.keyboard.press("Escape").catch(() => undefined);
  }
}

/**
 * Wait until keys typed into the pane reach the shell, and start from a known line editor.
 *
 * ⚠ THE XTERM IS NOT THE TERMINAL. It is drawn, and takes focus, before the relay socket is open,
 * and the relay drops a key typed while its socket is away (`terminal-relay.ts`). With the socket
 * held back 2.5 s, typing as soon as `.xterm-rows` was visible lost the whole line three times in
 * three. So wait for the host's screen to arrive (an attached pane shows the session's screen; a
 * fresh xterm shows nothing) and for the pane's "Reconnecting" line to be gone.
 *
 * ⚠ THEN CTRL-L, BECAUSE THE SESSION KEEPS THE LINE EDITOR'S STATE BETWEEN TESTS. A stray Escape
 * (see `closeViewer`) waits in readline for its second key. Ctrl-L is clear-screen alone and
 * clear-display after a pending Escape (bash 5.2: `"\C-l"`, `"\e\C-l"`), so either way readline is
 * back in its base keymap before the first typed key, and keys are read in the order they were sent,
 * so nothing has to be waited for after it. Not Ctrl-C: it works through a signal, and the keys
 * sent right after it race the shell's handling of it (six lines in eight did not run as typed).
 */
export async function readyToType(page: Page, surface: Locator, phone: boolean): Promise<void> {
  const pane = surface.locator("xpath=ancestor::*[@data-pdmux-pane][1]");
  await expect
    .poll(async () => (await surface.innerText()).trim().length, { message: "the host's screen reached the pane", timeout: 30_000 })
    .toBeGreaterThan(0);
  await expect(pane.locator(".pdmux-transport-note"), "the pane's relay is open").toHaveCount(0, { timeout: 30_000 });
  if (phone) await surface.tap();
  else await surface.click();
  await expect.poll(() => page.evaluate(() => document.activeElement?.className ?? ""), { timeout: 10_000 }).toContain("xterm-helper-textarea");
  await page.keyboard.press("Control+L");
}

/** Focus the pane, then have its shell write the fixture files and print their paths. */
async function writeFixture(page: Page, surface: Locator, phone: boolean): Promise<void> {
  await readyToType(page, surface, phone);

  const dir = fixtureDir();
  const make = [
    `cd ~ && rm -rf ${dir} && mkdir -p ${dir}/src`,
    `for i in $(seq 1 120); do echo "export const line$i = $i;"; done > ${dir}/src/app.ts`,
    `printf '# Linked notes\\n\\nSome **bold** words.\\n\\n- one\\n- two\\n' > ${dir}/README.md`,
    `echo plain-text-body > "${dir}/$(printf '${KOREAN_BYTES}').txt"`,
    `echo ${PNG} | base64 -d > ${dir}/logo.png`,
    // Both readable: a link is only ever confirmed for a file that is there (see `breakFile`).
    `echo secret > ${dir}/${PRINTED.locked}`,
    `echo was-here > ${dir}/${PRINTED.gone}`,
    `cd ${dir}`,
  ].join(" && ");
  // Relative to the session's directory, except two absolute ones.
  const print = [
    `printf '%s\\n' ${PRINTED.code} "$HOME/${dir}/${PRINTED.markdown}" "$(printf '${KOREAN_BYTES}').txt"`,
    `${PRINTED.image} ${PRINTED.missing} "$HOME/${dir}/${PRINTED.gone}" ${PRINTED.locked}`,
  ].join(" ");
  // ⚠ WAIT FOR THIS RUN'S OWN MARKER, NOT FOR A NAME. A pane that attaches to the session shows
  // the previous test's screen, which already holds every printed name (and the shell's job
  // notices): waiting for one returned before `clear`, and the paths vanished under the next step.
  // The shell computes the marker, so the echoed command line does not satisfy the wait.
  const stamp = Date.now() % 100_000_000;
  await page.keyboard.type(`${make} && clear && ${print} && echo printed-$((${stamp}+1))`);
  await page.keyboard.press("Enter");
  await expect.poll(() => surface.innerText(), { timeout: 20_000 }).toContain(`printed-${stamp + 1}`);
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


/**
 * Run a command in the pane's shell and wait until it has finished. The keyboard must be the
 * terminal's (the viewer gives it back on close). The marker is computed by the shell, so the
 * echoed command line does not satisfy the wait.
 */
export async function shell(page: Page, surface: Locator, command: string): Promise<void> {
  const focused = await page.evaluate(() => document.activeElement?.className ?? "");
  expect(focused, "the terminal has the keyboard").toContain("xterm-helper-textarea");
  const stamp = Date.now() % 100_000_000;
  await page.keyboard.type(`${command}; echo done-$((${stamp}+1))`);
  await page.keyboard.press("Enter");
  await expect.poll(() => surface.innerText(), { timeout: 10_000 }).toContain(`done-${stamp + 1}`);
}

/**
 * Confirm `name`'s link, then break the file from the shell, as it happens to a person: the link
 * was drawn while the file was fine, and the file changed before the click.
 *
 * - `lock` makes it unreadable for `restoreAfterMs` and then readable again (the viewer is modal,
 *   so the shell restores it by itself); the click must land inside that window.
 * - `remove` deletes it.
 *
 * The confirmation is remembered for 15 s (`FILE_LINK_CACHE_MS`), so the click that follows still
 * finds a link. Returns when the click has been made.
 */
export async function breakFile(page: Page, surface: Locator, mock: ResolveMock, name: string, how: "lock" | "remove", restoreAfterMs = 4_000): Promise<number> {
  const point = await textPoint(surface, name);
  await page.mouse.move(point.x - 30, point.y);
  await page.mouse.move(point.x, point.y, { steps: 3 });
  await expect.poll(() => underlined(surface, name), { timeout: 10_000 }).toBe(true);
  // Off the link while typing, so the click below is a fresh hover answered from the cache.
  await page.mouse.move(point.x, point.y + 400);
  const command = how === "lock"
    ? `chmod 000 ${name} && { (sleep ${restoreAfterMs / 1000}; chmod 644 ${name}) >/dev/null 2>&1 & }`
    : `rm -f ${name}`;
  const brokeAt = Date.now();
  await shell(page, surface, command);
  mock.broken.add(name);
  await clickLink(page, surface, name);
  return brokeAt;
}

/**
 * Remove the fixture folder through the product's own files route. In a `finally`: the full
 * suite's agent copy uses the real home, and two folders were once left there.
 */
export async function removeFixture(page: Page, hostId: string): Promise<void> {
  const base = process.env.E2E_BASE_URL ?? "http://localhost:5001";
  const response = await page.request.delete(`/api/hosts/${hostId}/files?path=${encodeURIComponent(fixtureDir())}&recursive=1`, {
    headers: { origin: base },
  });
  expect(response.ok(), `remove ${fixtureDir()}: ${response.status()}`).toBeTruthy();
}
