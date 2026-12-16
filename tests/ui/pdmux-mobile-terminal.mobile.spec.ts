import type { APIRequestContext, Page } from "@playwright/test";
import { expect, test, workerSession } from "../helpers/pdmux-test";
import { expectOnScreen, expectViewportBound } from "../helpers/geometry";
import { ready } from "../helpers/pdmux-hydration";
import { showPhoneView } from "../helpers/shell";

/**
 * Typing at a terminal from a phone.
 *
 * The user's own words for why this matters: they type in terminals on the phone often. So
 * these specs are about the three things that made that impossible rather than merely
 * cramped — a 3x3 grid of 12-character panes, a tap that never raised the keyboard
 * (`TerminalSurface.focus()` shipped with no call site), and no Esc/Tab/Ctrl/arrows on a
 * software keyboard.
 */

interface HostRow {
  id: string;
  label: string;
  online: boolean;
  enabled: boolean;
  terminal?: { nativeSessions: boolean };
}

async function onlineHost(request: APIRequestContext): Promise<HostRow | null> {
  const response = await request.get("/api/hosts");
  if (!response.ok()) return null;
  const hosts = (await response.json()) as HostRow[];
  return hosts.find((host) => host.online && host.enabled) ?? null;
}

/**
 * A host to point a pane at — online if this machine has one, otherwise any enabled host.
 *
 * The specs above type into a real PTY and must skip without an agent. TC-PDTERM-131 asserts
 * chrome that has to be on screen BEFORE the first tap, and a pane on an unreachable host
 * renders it just the same (the layout keeps such a slot on purpose — it works again when the
 * host comes back), so it stays honest on a machine whose agent is not attached.
 */
async function paneHost(request: APIRequestContext): Promise<HostRow | null> {
  const response = await request.get("/api/hosts");
  if (!response.ok()) return null;
  const hosts = (await response.json()) as HostRow[];
  return hosts.find((host) => host.online && host.enabled) ?? hosts.find((host) => host.enabled) ?? null;
}

interface SavedLayout {
  name: string;
  payload: Record<string, unknown>;
  isDefault: boolean;
}

async function readLayout(request: APIRequestContext): Promise<SavedLayout | null> {
  const response = await request.get("/api/prefs");
  if (!response.ok()) return null;
  const prefs = (await response.json()) as { layouts?: SavedLayout[] };
  const layout = prefs.layouts?.find((entry) => entry.isDefault) ?? prefs.layouts?.[0];
  return layout ? { name: layout.name, payload: layout.payload, isDefault: layout.isDefault ?? true } : null;
}

async function writeLayout(request: APIRequestContext, saved: SavedLayout | null): Promise<void> {
  if (!saved) return;
  await request.put(`/api/prefs/layouts/${encodeURIComponent(saved.name)}`, {
    data: { payload: saved.payload, isDefault: saved.isDefault },
  });
}

/** Show a region and wait for the shell to agree (tabs, or the header's Git toggle). */
async function showTab(page: Page, view: "hosts" | "terminal" | "git"): Promise<void> {
  await showPhoneView(page, view);
}

/**
 * Point the pane on screen at a session this worker owns (`workerSession()`).
 *
 * ⚠ NEVER TYPE INTO WHATEVER PANE IS ON SCREEN. The picker's session list is this
 * machine's REAL multiplexer sessions — editors, other agents' shells. A spec that typed
 * into the first pane sent `echo pdmux-key-27941` straight into a live agent session
 * (observed). A named session cannot be mistaken for someone's work.
 *
 * ⚠ THE PICKER CANNOT TELL WHETHER THE SESSION EXISTS YET. Its list is the host's last
 * heartbeat, which is up to one heartbeat interval (15 s) old. This helper used to look for
 * the session there and press "New session" when it was missing. The previous test had just
 * created it, the list did not show it yet, and the strict native create was refused:
 * "The terminal stopped with an error: SESSION_EXISTS". A later run on the same agent
 * then found two rows with the name (the tmux one TC-PDTERM-131 opens, and this native
 * one) and failed on strict mode. So the target is written to the layout with the intent
 * that joins the session or creates it on the host itself (`ensure`, the reopen-by-name
 * target), and no decision rests on a stale list. A host without native sessions gets the
 * tmux `new` target, which is `new -A` and joins in the same way.
 */
async function useOwnSession(page: Page, request: APIRequestContext, host: HostRow): Promise<void> {
  const own = workerSession();
  const saved = await readLayout(request);
  const base = saved ?? { name: "default", payload: {}, isDefault: true };
  const slot = host.terminal?.nativeSessions
    ? { id: "own-session", hostId: host.id, kind: "new", session: own, backend: "native", intent: "ensure" }
    : { id: "own-session", hostId: host.id, kind: "new", session: own };
  await writeLayout(request, {
    ...base,
    payload: { ...base.payload, mode: "split4", page: 0, slots: [slot], focusId: null, zoomId: null },
  });
  await ready(page, "/terminals");
  await showTab(page, "terminal");
  // A phone draws no pane head (the terminal header names the session), so the pane's own label
  // is in the page but hidden: attached and naming this worker's session is the claim.
  const label = page.locator(`[data-pdmux-pane]:not([hidden]) .pdmux-pane-label:has-text("${own}")`);
  await expect(label).toBeAttached({ timeout: 20_000 });
}


test.describe("pdmux terminal on a phone", () => {
  test("[TC-PDTERM-124] one pane fills the screen and the stored split is untouched", async ({ page, request, baseURL }) => {
    const saved = await readLayout(request);
    // A desktop split of nine on a 390px screen is nine panes about twelve characters
    // wide. The phone renders a projection instead — and must not write it back, because
    // this document is shared with the user's desktop. An account that has never saved a
    // layout gets one here, or there would be no stored split to protect.
    const desktop = saved ?? { name: "default", payload: {}, isDefault: true };
    // Paging needs somewhere to go: a stored terminal and the spare empty cell after it.
    // ⚠ A TERMINAL ON A HOST THAT STILL EXISTS. The shell renders a slot whose host was
    // deleted as an empty cell, so a dead slot left by another spec counted as "stored"
    // gave one empty cell and a disabled pager (a full run, after TC-PDUI-166 failed).
    const fleet = new Set(((await (await request.get("/api/hosts")).json()) as HostRow[]).map((row) => row.id));
    const kept = Array.isArray(desktop.payload.slots) ? (desktop.payload.slots as unknown[]) : [];
    const stored = kept.some((slot) => {
      const hostId = (slot as { hostId?: unknown } | null)?.hostId;
      return typeof hostId === "string" && fleet.has(hostId);
    });
    const host = stored ? null : await paneHost(request);
    test.skip(!stored && !host, "no host in the fleet — nothing to page between");
    const slots = host ? { slots: [{ id: "phone-pager", hostId: host.id, kind: "shell", session: null }] } : {};
    await writeLayout(request, { ...desktop, payload: { ...desktop.payload, mode: "split9", ...slots } });
    await ready(page, "/terminals");

    // CELLS, not panes: a cell may be empty (a first visit opens four and joins at most one
    // session), and the claim here is that a phone renders exactly ONE of them.
    // `:not([hidden])` matters: a pane that scrolled off the page stays MOUNTED and hidden
    // (that is what keeps its session alive), so counting every cell counts history too.
    const cells = page.locator("[data-pdmux-cell]:not([hidden])");
    await expect(cells).toHaveCount(1);
    await expectOnScreen(cells.first(), "the one cell on a phone");
    const panes = page.locator("[data-pdmux-pane]:not([hidden])");
    expect(await panes.count(), "a phone must never render two terminals at once").toBeLessThanOrEqual(1);
    const cols = await page.evaluate(() =>
      getComputedStyle(document.querySelector("[data-pdmux-grid]") as Element).gridTemplateColumns.split(" ").length,
    );
    expect(cols).toBe(1);

    // Move to another terminal the phone's way (the header's session sheet), which used to be
    // the pager…
    await page.getByTestId("phone-session-button").click();
    const rows = page.locator("[data-pdmux-phone-session]");
    if (await rows.count()) await rows.last().click();
    else await page.keyboard.press("Escape");
    await expect(cells).toHaveCount(1);
    await page.reload();
    await ready(page, "/terminals");

    // …and the desktop's split is still nine.
    const after = await readLayout(request);
    expect(after?.payload.mode, "a phone rewrote the layout everyone's desktop reads").toBe("split9");
    if (saved) await writeLayout(request, saved);
    else await request.delete(`/api/prefs/layouts/${desktop.name}`, { headers: { origin: new URL(baseURL ?? "").origin } });
  });

  test("[TC-PDTERM-125] a tab switch does not unmount the terminals", async ({ page, request }) => {
    const host = await onlineHost(request);
    test.skip(!host, "no online host — start an agent to exercise the terminal relay");
    if (!host) return;

    const saved = await readLayout(request);
    await ready(page, "/terminals");
    await showTab(page, "terminal");
    // Bring up a pane this suite owns: a first visit may have none at all.
    await useOwnSession(page, request, host);
    const pane = page.locator("[data-pdmux-pane]:not([hidden])").first();
    const surface = pane.locator("[data-pdmux-surface]");
    await expect(surface.locator(".xterm-rows")).toBeVisible({ timeout: 20_000 });

    // Mark the live element. If the region were unmounted rather than hidden, this marker
    // (and the session behind it) would be gone — a plain `shell` pane dies with its pane
    // and an attached session loses its scrollback.
    await pane.evaluate((el: HTMLElement & { __pdmuxProbe?: number }) => (el.__pdmuxProbe = 1));

    await showTab(page, "git");
    await expect(page.locator("[data-pdmux-grid]")).toBeHidden();
    await showTab(page, "terminal");

    const probe = await pane.evaluate((el: HTMLElement & { __pdmuxProbe?: number }) => el.__pdmuxProbe ?? null);
    expect(probe, "the pane was re-created, so its session was dropped").toBe(1);

    // …and it re-fitted: xterm's screen fills its box again rather than keeping the
    // dimensions it had while hidden.
    const fit = await pane.evaluate((el) => ({
      body: Math.round(el.querySelector(".pdmux-pane-body")?.getBoundingClientRect().width ?? 0),
      screen: Math.round(el.querySelector(".xterm-screen")?.getBoundingClientRect().width ?? 0),
    }));
    expect(fit.screen).toBeGreaterThan(0);
    expect(fit.body - fit.screen).toBeLessThan(24);
    await expectViewportBound(page);
    await writeLayout(request, saved);
  });

  test("[TC-PDTERM-126] tapping a pane raises the keyboard and the helper row sends keys", async ({
    page,
    request,
  }) => {
    const host = await onlineHost(request);
    test.skip(!host, "no online host — start an agent to exercise the terminal relay");
    if (!host) return;
    test.slow();

    const saved = await readLayout(request);
    await ready(page, "/terminals");
    await showTab(page, "terminal");
    // Everything below TYPES, so it must be typing into a session this test created.
    await useOwnSession(page, request, host);
    const pane = page.locator("[data-pdmux-pane]:not([hidden])").first();
    const surface = pane.locator("[data-pdmux-surface]");
    await expect(surface.locator(".xterm-rows")).toBeVisible({ timeout: 20_000 });

    // A tap must hand focus to the terminal's own input. Nothing called
    // `TerminalSurface.focus()` before, so the guard took the tap, unmounted, and focus
    // fell to <body> — on a phone that means the software keyboard never appears, which is
    // the whole difference between "cramped" and "cannot type".
    // Tap what a finger actually lands on: an unfocused pane wears the click guard, and it
    // is the guard's release that hands focus to the terminal.
    // The guard is keyboard-only now; a finger lands on the terminal itself.
    const guard = pane.locator("[data-pdmux-surface]");
    if ((await guard.count()) > 0) await guard.tap();
    else await surface.tap();
    await expect
      .poll(async () => page.evaluate(() => document.activeElement?.className ?? ""), { timeout: 10_000 })
      .toContain("xterm-helper-textarea");

    // The helper row exists because no software keyboard has these keys.
    const keys = page.locator("[data-testid='terminal-keys']");
    await expect(keys).toBeVisible();
    await expectOnScreen(keys, "soft keyboard helper row");

    /**
     * Enter is on the row's FIRST page — there is no popover, and no page to turn first.
     *
     * A coding CLI's question is answered with the arrows and Enter, and a row that hid Enter
     * one turn away made the phone's own keyboard the only way to answer. TC-PDUI-197 owns the
     * paging; this is the live proof that a key reached this way actually arrives at the PTY.
     */
    const marker = `pdmux-key-${Date.now().toString().slice(-5)}`;
    await page.keyboard.type(`echo ${marker}`);
    const paneBefore = await surface.boundingBox();
    await expect(page.locator("[data-testid='terminal-key-enter']")).toBeVisible();
    await page.locator("[data-testid='terminal-key-enter']").tap();
    await expect
      .poll(async () => (await surface.innerText()).replace(/\s+/g, ""), { timeout: 20_000 })
      .toContain(marker);

    // ⚠ Neither a key nor the page turn may steal focus, or the keyboard closes under the
    // user's hand — which would make the whole row useless for its purpose.
    expect(await page.evaluate(() => document.activeElement?.className ?? "")).toContain("xterm-helper-textarea");

    // Turning the page does not cost the pane a single pixel of height, and nothing is drawn
    // over the terminal: only an engine can answer that, because jsdom lays nothing out.
    expect(await page.locator("[data-pdmux-popover='terminal-keys']").count(), "the popover came back").toBe(0);
    await page.locator("[data-testid='terminal-keys-cycle']").tap();
    const paneAfter = await surface.boundingBox();
    expect(paneBefore && paneAfter, "no box to compare").toBeTruthy();
    if (paneBefore && paneAfter) {
      expect(paneAfter.height, "turning the page shrank the terminal").toBe(paneBefore.height);
    }
    // …and the row is still exactly one line of controls, on the narrowest phone we support.
    await page.setViewportSize({ width: 320, height: 720 });
    await page.waitForTimeout(300);
    const rowTops = await page
      .locator("[data-pdmux-keys] button")
      .evaluateAll((els) => [...new Set(els.map((el) => Math.round(el.getBoundingClientRect().top)))]);
    expect(rowTops, `the key row wrapped onto ${rowTops.length} lines at 320px`).toHaveLength(1);

    // Scrolling is the finger's drag (TC-PDTERM-239): the row carries no scroll buttons.
    expect(await page.locator("[data-pdmux-scroll]").count(), "a scroll button is back on the row").toBe(0);
    await expectViewportBound(page);

    // Give the user their own pane back.
    await writeLayout(request, saved);
  });

  /**
   * The phone's keyboard stays closed while the row's keys answer a question: a press does not
   * take focus, and `helperKey` used to focus the terminal after every key, which OPENED the
   * keyboard when it was closed. The two keys a coding CLI's yes/no needs are the first page's
   * down arrow and Enter; they must reach the shell in that order with no focus in the terminal.
   */
  test("[TC-PDTERM-240] the first page's keys answer a question without opening the keyboard", async ({ page, request }) => {
    const host = await onlineHost(request);
    test.skip(!host, "no online host — start an agent to exercise the terminal relay");
    if (!host) return;
    test.slow();

    const saved = await readLayout(request);
    await page.addInitScript(() => {
      const original = WebSocket.prototype.send;
      const seen: string[] = [];
      (window as unknown as { __pdmuxSent: string[] }).__pdmuxSent = seen;
      WebSocket.prototype.send = function patched(this: WebSocket, data: Parameters<WebSocket["send"]>[0]) {
        if (typeof data === "string") seen.push(data);
        return original.call(this, data);
      };
    });
    await ready(page, "/terminals");
    await showTab(page, "terminal");
    await useOwnSession(page, request, host);
    const pane = page.locator("[data-pdmux-pane]:not([hidden])").first();
    await expect(pane.locator("[data-pdmux-surface] .xterm-rows")).toBeVisible({ timeout: 20_000 });
    // Nobody tapped the terminal: its input is not focused, so the keyboard is closed.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    expect(await page.evaluate(() => document.activeElement?.className ?? "")).not.toContain("xterm-helper-textarea");

    const sentInputs = async (): Promise<string[]> =>
      page.evaluate(() => {
        const frames = (window as unknown as { __pdmuxSent?: string[] }).__pdmuxSent ?? [];
        return frames
          .map((raw) => {
            try {
              return JSON.parse(raw) as { type?: string; data?: string };
            } catch {
              return null;
            }
          })
          .filter((frame): frame is { type: string; data: string } => frame?.type === "input" && typeof frame.data === "string")
          .map((frame) => frame.data);
      });
    const before = (await sentInputs()).length;
    await page.locator("[data-testid='terminal-key-down']").tap();
    await page.locator("[data-testid='terminal-key-enter']").tap();
    await expect.poll(async () => (await sentInputs()).slice(before).join(""), { timeout: 10_000 }).toContain("\u001b[B\r");
    // The page that was showing is still the first one: no turn was needed.
    await expect(page.locator("[data-pdmux-keys]")).toHaveAttribute("data-pdmux-keyset", "main");
    expect(
      await page.evaluate(() => document.activeElement?.className ?? ""),
      "a key press opened the phone's keyboard",
    ).not.toContain("xterm-helper-textarea");

    await writeLayout(request, saved);
  });

  test("[TC-PDTERM-127] a composed syllable arrives once, not as separate jamo", async ({ page, request }) => {
    const host = await onlineHost(request);
    test.skip(!host, "no online host — start an agent to exercise the terminal relay");
    if (!host) return;
    test.slow();

    const saved = await readLayout(request);
    // Record what the page sends, before anything opens a socket. `WebSocket.prototype.send`
    // is the app's own transport, so this observes the real path without touching the app.
    await page.addInitScript(() => {
      const original = WebSocket.prototype.send;
      const seen: string[] = [];
      (window as unknown as { __pdmuxSent: string[] }).__pdmuxSent = seen;
      WebSocket.prototype.send = function patched(this: WebSocket, data: Parameters<WebSocket["send"]>[0]) {
        if (typeof data === "string") seen.push(data);
        return original.call(this, data);
      };
    });
    await ready(page, "/terminals");
    await showTab(page, "terminal");
    await useOwnSession(page, request, host);
    const pane = page.locator("[data-pdmux-pane]:not([hidden])").first();
    const surface = pane.locator("[data-pdmux-surface]");
    await expect(surface.locator(".xterm-rows")).toBeVisible({ timeout: 20_000 });
    // The guard is keyboard-only now; a finger lands on the terminal itself.
    const guard = pane.locator("[data-pdmux-surface]");
    if ((await guard.count()) > 0) await guard.tap();
    await expect
      .poll(async () => page.evaluate(() => document.activeElement?.className ?? ""), { timeout: 10_000 })
      .toContain("xterm-helper-textarea");

    /**
     * REPORTED FROM A PHONE: Korean came out as `ㅎㅏㄴ` instead of `한`.
     *
     * The sequence below is what iOS reports for marked text — `input` events with
     * `inputType: "insertText"` AND `isComposing: true`, one per jamo, then a commit. xterm's
     * own handler ignores `isComposing`, so each of those used to be sent to the PTY. It is
     * synthesised here because no headless engine has a Korean IME, and CDP's own
     * composition path reports `insertCompositionText` (i.e. it cannot reproduce the bug).
     */
    /**
     * Measured ON THE WIRE, not on screen.
     *
     * The screen is the wrong instrument here: the session is reused across runs, the pane
     * draws a status bar with a clock in it, `sh` has no line editing to clear with, and a
     * re-fit reflows wrapped rows — so its text moves for reasons that have nothing to do
     * with this bug. What the bug is actually about is what the browser SENDS, so the socket
     * is where it is measured. `input` frames are the protocol's own shape
     * (`terminalClientFrameSchema`), so this reads the real contract rather than a proxy.
     */
    const sentInputs = async (): Promise<string[]> =>
      page.evaluate(() => {
        const frames = (window as unknown as { __pdmuxSent?: string[] }).__pdmuxSent ?? [];
        return frames
          .map((raw) => {
            try {
              return JSON.parse(raw) as { type?: string; data?: string };
            } catch {
              return null;
            }
          })
          .filter((frame): frame is { type: string; data: string } => frame?.type === "input" && typeof frame.data === "string")
          .map((frame) => frame.data);
      });

    const beforeCount = (await sentInputs()).length;

    /**
     * REPORTED FROM A PHONE: Korean came out as `ㅎㅏㄴ` instead of `한`.
     *
     * The sequence below is what iOS reports for marked text — `input` events with
     * `inputType: "insertText"` AND `isComposing: true`, one per jamo, then a commit. xterm's
     * own handler ignores `isComposing`, so each of those used to be sent to the PTY. It is
     * synthesised here because no headless engine has a Korean IME, and CDP's own composition
     * path reports `insertCompositionText` (i.e. it cannot reproduce the bug).
     */
    await page.evaluate(() => {
      const area = document.querySelector(".xterm-helper-textarea") as HTMLTextAreaElement;
      const composing = (data: string) => {
        area.value = data;
        area.dispatchEvent(
          new InputEvent("input", { data, inputType: "insertText", isComposing: true, bubbles: true, composed: true }),
        );
      };
      area.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      for (const step of ["ㅎ", "하", "한"]) {
        area.dispatchEvent(new CompositionEvent("compositionupdate", { data: step, bubbles: true }));
        composing(step);
      }
      area.dispatchEvent(new CompositionEvent("compositionend", { data: "한", bubbles: true }));
    });

    // Exactly one frame, carrying the syllable: not three jamo (the reported bug) and not the
    // syllable twice (what a naive fix produces, because xterm ALSO finalises the composition).
    await expect.poll(async () => (await sentInputs()).length, { timeout: 15_000 }).toBeGreaterThan(beforeCount);
    await page.waitForTimeout(700);
    const added = (await sentInputs()).slice(beforeCount);
    expect(added, `frames the composition produced: ${JSON.stringify(added)}`).toEqual(["한"]);

    // Leave the prompt clean and the layout as it was.
    await page.keyboard.press("Control+U");
    await writeLayout(request, saved);
  });

  test("[TC-PDTERM-128] a line composed in the input field reaches the shell once", async ({ page, request }) => {
    const host = await onlineHost(request);
    test.skip(!host, "no online host — start an agent to exercise the terminal relay");
    if (!host) return;
    test.slow();

    const saved = await readLayout(request);
    await page.addInitScript(() => {
      const original = WebSocket.prototype.send;
      const seen: string[] = [];
      (window as unknown as { __pdmuxSent: string[] }).__pdmuxSent = seen;
      WebSocket.prototype.send = function patched(this: WebSocket, data: Parameters<WebSocket["send"]>[0]) {
        if (typeof data === "string") seen.push(data);
        return original.call(this, data);
      };
    });
    await ready(page, "/terminals");
    await showTab(page, "terminal");
    await useOwnSession(page, request, host);
    const pane = page.locator("[data-pdmux-pane]:not([hidden])").first();
    const surface = pane.locator("[data-pdmux-surface]");
    await expect(surface.locator(".xterm-rows")).toBeVisible({ timeout: 20_000 });
    // The guard is keyboard-only now; a finger lands on the terminal itself.
    const guard = pane.locator("[data-pdmux-surface]");
    if ((await guard.count()) > 0) await guard.tap();

    /**
     * WHY A FIELD AND NOT THE TERMINAL: a mobile IME needs a real input to compose in. In a
     * terminal's hidden textarea, iOS delivered each Korean jamo as finished text, so `한글`
     * arrived as `ㅎ ㅏ ㄴ` (reported, twice). Composing here is the platform's own path;
     * this spec locks the seam between that field and the PTY.
     */
    const composer = page.locator("[data-testid='terminal-composer-input']");
    await expect(composer).toBeVisible();
    await expectOnScreen(composer, "composer input");
    // 16px or the phone zooms the whole shell when this is focused.
    expect(await composer.evaluate((el) => Math.round(parseFloat(getComputedStyle(el).fontSize)))).toBeGreaterThanOrEqual(16);

    /**
     * Flush on the page, edge to edge, one soft line above the input and the keys, and no frame:
     * the focused pane's outline used to draw a dark 1px line inset around both rows (2026-12
     * review, h), and the key row drew a second line of its own.
     */
    const frame = await page.evaluate(() => {
      const area = document.querySelector<HTMLElement>("[data-pdmux-composer]")!;
      const keys = document.querySelector<HTMLElement>("[data-pdmux-keys]")!;
      const pane = area.closest<HTMLElement>("[data-pdmux-pane]")!;
      const box = area.getBoundingClientRect();
      const style = (el: HTMLElement): CSSStyleDeclaration => getComputedStyle(el);
      return {
        left: Math.round(box.left),
        right: Math.round(innerWidth - box.right),
        paneOutline: style(pane).outlineStyle === "none" ? 0 : parseFloat(style(pane).outlineWidth),
        paneBorder: [style(pane).borderLeftWidth, style(pane).borderRightWidth, style(pane).borderBottomWidth].map(parseFloat),
        lines: [area, keys].map((el) => parseFloat(style(el).borderTopWidth)),
        sides: [area, keys].flatMap((el) => [style(el).borderLeftWidth, style(el).borderRightWidth].map(parseFloat)),
      };
    });
    expect(frame, "the composer is drawn inside a frame").toEqual({ left: 0, right: 0, paneOutline: 0, paneBorder: [0, 0, 0], lines: [1, 0], sides: [0, 0, 0, 0] });

    const sentInputs = async (): Promise<string[]> =>
      page.evaluate(() => {
        const frames = (window as unknown as { __pdmuxSent?: string[] }).__pdmuxSent ?? [];
        return frames
          .map((raw) => {
            try {
              return JSON.parse(raw) as { type?: string; data?: string };
            } catch {
              return null;
            }
          })
          .filter((frame): frame is { type: string; data: string } => frame?.type === "input" && typeof frame.data === "string")
          .map((frame) => frame.data);
      });

    const before = (await sentInputs()).length;
    await composer.fill("echo 한글");
    await composer.press("Enter");

    // One frame, the whole line, with the carriage return a shell needs — and the field is
    // cleared so the next line starts empty.
    await expect.poll(async () => (await sentInputs()).length, { timeout: 10_000 }).toBeGreaterThan(before);
    await page.waitForTimeout(400);
    expect((await sentInputs()).slice(before)).toEqual(["echo 한글\r"]);
    await expect(composer).toHaveValue("");

    // …and the shell ran it: the syllables survive the round trip intact.
    await expect
      .poll(async () => (await surface.innerText()).replace(/\s+/g, ""), { timeout: 15_000 })
      .toContain("한글");

    await writeLayout(request, saved);
  });

  test("[TC-PDTERM-131] the composer is there before the first tap, and never on a desktop pane", async ({
    page,
    browser,
    request,
    e2eState,
  }) => {
    const host = await paneHost(request);
    test.skip(!host, "no host in the fleet — nothing to put in a cell");
    if (!host) return;

    const saved = await readLayout(request);
    /**
     * The state a phone actually opens in: one terminal in the first cell and NOTHING
     * focused. Seeded through the API rather than by driving the picker, because the claim is
     * about a screen nobody has touched — every tap the setup spends is a tap that could be
     * the thing making the composer appear. `workerSession()` is this worker's own session,
     * so nothing here can land in somebody's work.
     */
    await writeLayout(request, {
      name: saved?.name ?? "default",
      payload: {
        mode: "split4",
        page: 0,
        slots: [{ id: "s1", hostId: host.id, kind: "new", session: workerSession() }],
        focusId: null,
        zoomId: null,
      },
      isDefault: true,
    });
    await ready(page, "/terminals");

    // No tap, no swipe, no tab: a phone opens on the terminal view by itself.
    await expect(page.locator("[data-testid='dashboard-shell']")).toHaveAttribute("data-view", "terminal");
    const pane = page.locator("[data-pdmux-pane]:not([hidden])");
    await expect(pane).toHaveCount(1);
    /**
     * …and that pane is NOT focused. That is the state the defect was reported in: the
     * composer required `focused || zoomed`, nothing is focused on a phone until a finger
     * lands, so the ONLY way to type Korean/Japanese/Chinese (pdmux-work/docs/IME_INPUT.md) was hidden
     * behind a tap on a pane the user had no reason to think was inert. Chrome's device
     * emulation never showed it, because its pane came up focused.
     */
    await expect(pane).toHaveAttribute("data-pdmux-focused", "false");
    await expect(pane.locator("[data-pdmux-guard]")).toHaveCount(1);

    const composer = page.locator("[data-testid='terminal-composer-input']");
    await expect(composer).toBeVisible();
    await expectOnScreen(composer, "composer input before any tap");
    await expect(page.locator("[data-testid='terminal-keys']")).toBeVisible();
    // ONE field, not one per mounted pane: a pane that scrolled off the page stays mounted
    // (that is what keeps its session), and a hidden second input field is still a field.
    await expect(page.locator("[data-testid='terminal-composer']")).toHaveCount(1);

    /**
     * The guard is still there and still the thing a finger lands on (asserted above): the
     * composer appearing early must not cost the tap that hands the terminal its focus, which
     * is the only way a software keyboard opens. The live gesture — tap, xterm textarea
     * focused, keys reaching the PTY — is TC-PDTERM-126, and `surface.focus()` inside that
     * gesture is locked without a browser by TC-PDTERM-131 in packages/ui. It cannot be
     * re-asserted here, because an unreachable pane's "not reachable" overlay covers its own
     * guard, and this spec deliberately runs without requiring an attached agent.
     */

    /**
     * The SAME layout on a desktop: a pointer-fine screen with a pane merely visible must not
     * grow a composer. `keyBar` is `(pointer: coarse)` and that is the whole gate, which is
     * why relaxing the focus test above cannot leak onto a desktop. A fresh context rather
     * than a resize: the media query is the device's, not the viewport's.
     */
    const desktop = await browser.newContext({
      storageState: e2eState,
      baseURL: process.env.E2E_BASE_URL ?? "http://localhost:5001",
      viewport: { width: 1280, height: 900 },
    });
    try {
      const wide = await desktop.newPage();
      await ready(wide, "/terminals");
      const cells = wide.locator("[data-pdmux-cell]:not([hidden])");
      expect(await cells.count(), "a desktop shows the user's split, not one cell").toBeGreaterThan(1);
      await expect(wide.locator("[data-pdmux-pane]:not([hidden])")).toHaveCount(1);
      expect(
        await wide.locator("[data-testid='terminal-composer']").count(),
        "a desktop pane that is merely visible grew a composer",
      ).toBe(0);
      expect(await wide.locator("[data-testid='terminal-keys']").count()).toBe(0);
    } finally {
      await desktop.close();
    }

    await writeLayout(request, saved);
  });

  test("[TC-PDUI-156] the shell yields to the software keyboard", async ({ page }) => {
    await ready(page, "/terminals");
    await showTab(page, "terminal");
    const shell = page.locator("[data-testid='dashboard-shell']");

    // No headless engine can raise a real keyboard, so the visual viewport reports one: it
    // shrinks while the layout viewport keeps its height, as on both engines. The app reads
    // it through `trackVisualViewport` and sizes the frame around the shell, so this drives
    // the same path a phone does rather than writing the result into the DOM.
    const reportVisualHeight = (height: number | null): Promise<void> =>
      page.evaluate((value) => {
        const viewport = window.visualViewport;
        if (!viewport) throw new Error("this engine has no visualViewport");
        if (value === null) Reflect.deleteProperty(viewport, "height");
        else Object.defineProperty(viewport, "height", { configurable: true, get: () => value });
        viewport.dispatchEvent(new Event("resize"));
      }, height);

    await reportVisualHeight(440);
    await expect(shell).toHaveAttribute("data-keyboard", "open");

    const facts = await page.evaluate(() => {
      const box = (selector: string) => {
        const rect = document.querySelector(selector)?.getBoundingClientRect();
        return { h: Math.round(rect?.height ?? 0), bottom: Math.round(rect?.bottom ?? 0) };
      };
      return { shell: box(".pdmux-shell"), tabs: box("[data-testid='shell-tabs']"), grid: box("[data-pdmux-grid]") };
    });

    expect(facts.shell.h, "the shell must take the visible height, not the layout one").toBe(440);
    // The tab bar is navigation nobody is doing while typing, and those 48px are the ones
    // the terminal needs.
    expect(facts.tabs.h, "the tab bar must yield to the keyboard").toBe(0);
    expect(facts.grid.bottom).toBeLessThanOrEqual(440);
    expect(facts.grid.h).toBeGreaterThan(200);
    await expectViewportBound(page);

    // And the whole screen comes back when the keyboard goes.
    await reportVisualHeight(null);
    await expect(shell).toHaveAttribute("data-keyboard", "closed");
    const restored = await page.evaluate(() => ({
      shell: Math.round(document.querySelector(".pdmux-shell")?.getBoundingClientRect().height ?? 0),
      layout: document.documentElement.clientHeight,
      tabs: Math.round(document.querySelector("[data-testid='shell-tabs']")?.getBoundingClientRect().height ?? 0),
    }));
    expect(restored.shell).toBe(restored.layout);
    expect(restored.tabs).toBeGreaterThan(0);
  });
});
