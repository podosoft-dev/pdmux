import { expect, test } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { clickUntil } from "../helpers/pdmux-hydration";
import { openSidebar, openUserMenu, openSettings } from "../helpers/shell";
import { continueRoute } from "../helpers/pdmux-route";
import { inAnyLanguage, text } from "../helpers/catalogue";

/** A marker written onto a live element; it survives only if the element does. */
type Marked = HTMLElement & { __pdmuxMark?: number };
const MARK = 5107;

/**
 * The fleet's settings, from the screen.
 *
 * Every one of these used to be reachable only with `curl` — including the switch that
 * turns on automatic deletion of hosts that have gone silent, which is exactly the
 * setting nobody should have to write a raw HTTP call to find. So what these specs
 * measure is not "the form renders": it is that the screen REFUSES what the API would
 * refuse (beside the field, before the request), SENDS only what changed, and does not
 * let anyone arm host deletion without being told what it takes.
 *
 * ⚠ THE CURRENT VALUES COME FROM THE SERVER LOADER, so `page.route` cannot fabricate
 * them — the shell reads `/api/fleet/settings` in `+layout.server.ts` and a browser
 * route never sees that request (the same constraint TC-PDWEB-018 records). The GETs
 * are therefore real and only the WRITES are intercepted, which is also what keeps
 * these specs from changing the settings of the fleet this deployment actually uses.
 */

/** A fleet row as `GET /hosts` returns it — enough of one for the sidebar and the sweep. */
type MockHost = Record<string, unknown>;
function mockHost(label: string, lastSeenAt: string | null): MockHost {
  return {
    id: `00000000-0000-4000-8000-${label.replace(/\W/g, "").slice(-12).padStart(12, "0")}`,
    label,
    address: null,
    agentAddress: null,
    description: null,
    tags: [],
    sortOrder: 0,
    enabled: true,
    agentVersion: "1.5.0",
    latestAgentVersion: "1.5.0",
    agentVersionState: "current",
    lastUpdate: null,
    os: "linux",
    arch: "amd64",
    capabilities: [],
    lastSeenAt,
    online: lastSeenAt !== null,
    connected: false,
    resource: null,
    sessions: [],
    usage: [],
    diagnostics: [],
    services: [],
  };
}

function daysAgoIso(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

test.describe.serial("pdmux fleet settings", () => {
  /**
   * OFF is the state these specs describe, and the state the fleet has to be left in.
   *
   * It is a precondition rather than an assumption: the sweep is a real server-side job,
   * so the suite's fleet left armed by an earlier run (or an interrupted one) would let it
   * delete rows nobody pointed at — and the "off" copy this suite reads would be a lie
   * about the fleet in front of it. The settings belong to the organization every worker
   * shares, so a spec that writes anything but OFF runs in the exclusive phase.
   */
  test.beforeAll(async ({ playwright, baseURL, e2eState }) => {
    const request = await playwright.request.newContext({ baseURL, storageState: e2eState });
    await request.put("/api/fleet/settings", { data: { staleHostRetentionDays: 0 } });
    await request.dispose();
  });

  test("[TC-PDWEB-023] every setting is on the settings screen, in tabs by kind, with the sweep apart", async ({ page }) => {
    /**
     * The defect this screen exists for: fourteen settings, no screen. So the first
     * thing worth asserting is that all fourteen are HERE — a group that quietly drops
     * one recreates the original bug one field at a time.
     *
     * And that they are grouped by blast radius rather than listed: cadence, stored
     * history, caps, lists, and the host sweep on its own. The sweep's card has to say
     * what its non-zero values cost, because a retention number that reads like
     * `metricRetentionDays` is a number people set by analogy.
     */
    // Entered the way an operator enters it: from the dashboard, through the sidebar's
    // own nav. The collapsed state is persisted, so open it rather than assuming — and
    // only the dashboard carries the toggle, so this has to happen before the move.
    await ready(page, "/terminals");
    await openSidebar(page);
    const sidebar = page.locator("[data-pdmux-sidebar]");
    await sidebar.evaluate((el: Marked, mark: number) => (el.__pdmuxMark = mark), MARK);

    await openSettings(page, "fleet");
    await expect(page.getByTestId("fleet-settings-panel")).toBeVisible();
    // In the product shell, beside the fleet it is about — not in the admin console.
    // The cards are the same live element they were on the dashboard, so this is one
    // level inside the shell rather than a screen of its own.
    expect(await sidebar.evaluate((el: Marked) => el.__pdmuxMark ?? null)).toBe(MARK);

    // One kind of decision per tab (2026-10-19: on one page the form read as one long list).
    // Every group is still on this screen — a tab away — and the fields add up to all of them.
    const tabs: [string, string[]][] = [
      ["collection", ["cadence", "history"]],
      ["limits", ["caps", "workflows", "lists"]],
      ["access", ["access"]],
      // The emergency stop for automated input has a tab of its own.
      ["automation", ["automation"]],
      ["sweep", ["sweep"]],
    ];
    let fields = 0;
    for (const [tab, groups] of tabs) {
      await page.locator(`[data-testid='fleet-tab-${tab}']`).click();
      // The open tab is the first; choosing another puts it in the address, for linking.
      if (tab !== "collection") await expect(page).toHaveURL(new RegExp(`tab=${tab}`));
      for (const group of groups) await expect(page.locator(`[data-testid='fleet-group-${group}']`)).toBeVisible();
      // Visible ones only: the other tabs stay in the page, hidden, so a draft survives a switch.
      fields += await page.locator("[data-testid^='fleet-field-']:visible").count();
    }
    // ⚠ THE COUNT IS THE POINT. Fifteen numbers and two lists; a setting missing from
    // the screen is a setting that is still curl-only.
    expect(fields).toBe(17);
    await page.locator("[data-testid='fleet-tab-collection']").click();

    // What the settings of a card have in common is behind the circled i at its title.
    await page.getByRole("button", { name: "Help: Stored history", exact: true }).click();
    await expect(page.locator("[data-testid='info-hint-content']")).toContainText("use less storage");
    await page.keyboard.press("Escape");
    // The bounds are on screen, so an out-of-range value is knowable before it is typed.
    await expect(page.locator("[data-testid='fleet-bounds-heartbeatSec']")).toContainText("3600");

    // The sweep says what is LOST — the cascade is why this is not just another
    // retention number, and it is the only reason a warning here is worth the space.
    await page.locator("[data-testid='fleet-tab-sweep']").click();
    const sweep = page.locator("[data-testid='fleet-sweep-loses']");
    await expect(sweep).toContainText(/tokens and history|토큰 및 이력/);
    await expect(sweep).toContainText(/Register them again|재등록/);
    // Off is the shipped state and the card says so rather than leaving `0` to be read.
    await expect(page.getByTestId("fleet-field-staleHostRetentionDays")).toHaveValue("0");
    await expect(page.getByTestId("fleet-sweep-state")).toHaveText(
      inAnyLanguage((language) => text(language, "dash.fleet.sweep.offNote"), { exact: true }),
    );
  });

  test("[TC-PDWEB-023] a help button clicked while its panel still scrolls keeps its explanation", async ({ page }) => {
    /**
     * REPORTED 2026-12-10 by this spec: the bottom-most help button of the 720px dialog never
     * opened. It predates the 2026-12 shell rounds. The click scrolled the panel to reveal the
     * button, the click's focus opened the hint, and that scroll's event — a frame late —
     * closed it again: a tooltip closes when its trigger's container scrolls. A person meets
     * the same thing clicking during trackpad inertia. A click now pins the hint.
     */
    await page.setViewportSize({ width: 1280, height: 720 });
    await ready(page, "/terminals");
    await openSettings(page, "fleet");
    const panel = page.getByTestId("fleet-settings-panel");
    await panel.evaluate((element) => (element.scrollTop = 0));
    const help = page.getByRole("button", { name: "Help: Collection cadence", exact: true });
    const box = (await help.boundingBox())!;
    // Scroll a pixel a frame for ten frames and click straight away, at the button's spot:
    // `locator.click()` would wait for the scroll to settle and miss the case.
    await panel.evaluate((element) => {
      let steps = 0;
      const step = (): void => {
        element.scrollTop += 1;
        if (++steps < 10) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect.poll(() => panel.evaluate((element) => element.scrollTop)).toBe(10);
    await page.waitForTimeout(300);
    await expect(page.locator("[data-testid='info-hint-content']")).toBeVisible();
    await expect(help).toHaveAttribute("aria-expanded", "true");
    // Pinned is not stuck: Escape lets it go, and so does the button again.
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-testid='info-hint-content']")).toHaveCount(0);
    await help.click();
    await expect(page.locator("[data-testid='info-hint-content']")).toBeVisible();
    await help.click();
    await expect(help).toHaveAttribute("aria-expanded", "false");
  });

  test("[TC-PDWEB-026] no group clips its own fields, and the column scrolls instead", async ({ page }) => {
    /**
     * REPORTED, on this screen, before it shipped: only the first field of the
     * first group could be reached. The page did not scroll and every card was cut
     * off mid-field — most of the settings this screen exists to expose were
     * unreachable.
     *
     * ⚠ NO DOM ASSERTION CAN SEE THIS. The inputs are all present, all enabled, and
     * `getBoundingClientRect` returns sane coordinates for a node its ancestor is
     * clipping — a "is it visible" check passes on the broken page. The measurement
     * has to be the overflow itself.
     *
     * The cause: the shell gives this column a fixed height, a flex column shrinks
     * its children by default, and the shadcn card is `overflow-hidden` — so a card
     * with more content than room left silently clips instead of pushing the column
     * into scrolling.
     */
    // Every tab: a card that clips is clipped whichever tab it is on.
    await ready(page, "/settings");
    for (const tab of ["collection", "access", "sweep", "limits"]) {
      await page.locator(`[data-testid='fleet-tab-${tab}']`).click();
      await expect(page.locator("[data-testid^='fleet-group-']:visible").first()).toBeVisible();
      const clipped = await page.evaluate(() =>
        [...document.querySelectorAll("[data-testid^='fleet-group-']")]
          .filter((card) => card.scrollHeight > card.clientHeight + 2)
          .map((card) => (card as HTMLElement).dataset.testid ?? ""),
      );
      expect(clipped, `these groups on the ${tab} tab are hiding their own fields`).toEqual([]);
    }
    // The longest tab (caps and lists) is left open for the scrolling half below.

    // And the column really is the thing that scrolls, so the clipping was not
    // simply traded for a page that ends early.
    const panel = await page.evaluate(() => {
      const el = document.querySelector("[data-testid='fleet-settings-panel']");
      return el ? { scrollH: el.scrollHeight, clientH: el.clientHeight } : null;
    });
    expect(panel).not.toBeNull();
    expect(panel!.scrollH, "the column does not overflow, so nothing proves it scrolls").toBeGreaterThan(
      panel!.clientH,
    );

    // The last control on the longest tab must be reachable by scrolling to it.
    const last = page.locator("[data-testid^='fleet-field-']:visible").last();
    await last.scrollIntoViewIfNeeded();
    await expect(last).toBeInViewport();
  });

  test("[TC-PDWEB-024] an out-of-range value is refused beside the field, and only the change is sent", async ({
    page,
    playwright,
    baseURL,
    e2eState,
  }) => {
    /**
     * The failure the operator used to get was a 400 from `curl`. On a screen that is
     * a toast that says "something went wrong" while the field that is wrong sits
     * somewhere above the fold — so the refusal happens here, against the same bounds
     * the API enforces, and the request is never made.
     *
     * ⚠ AND THE BODY IS ASSERTED, not just the fact that one was sent. `PUT
     * /fleet/settings` upserts what it is given, so a form that posted all fourteen
     * would stamp this browser's view over any change made between load and click.
     */
    const request = await playwright.request.newContext({ baseURL, storageState: e2eState });
    try {
      // The real document, so the mocked answer is a whole one — the page re-seeds its
      // form from the PUT's response, and a partial body would blank every other field.
      const baseline = (await (await request.get("/api/fleet/settings")).json()) as Record<string, unknown>;
      const target = baseline.heartbeatSec === 9 ? 8 : 9;

      const bodies: Record<string, unknown>[] = [];
      await page.route("**/api/fleet/settings", async (route) => {
        if (route.request().method() !== "PUT") return continueRoute(route);
        const sent = route.request().postDataJSON() as Record<string, unknown>;
        bodies.push(sent);
        return route.fulfill({ json: { ...baseline, ...sent } });
      });

      await ready(page, "/settings");
      const field = page.locator("[data-testid='fleet-field-heartbeatSec']");
      const save = page.locator("[data-testid='settings-save']");

      // Nothing typed yet: there is nothing to save, so there is no button to press.
      await expect(save).toBeDisabled();

      await field.fill("0");
      await expect(page.locator("[data-testid='fleet-error-heartbeatSec']")).toContainText(/between 1 and 3600|1 과 3600 사이/);
      await expect(field).toHaveAttribute("aria-invalid", "true");
      await expect(save).toBeDisabled();

      // ⚠ THE CONTROL for "refused before the request": force the click anyway. A
      // disabled button that still fired would pass every assertion above.
      await save.click({ force: true });
      expect(bodies, "an out-of-range value reached the server").toHaveLength(0);

      // The other end of the range, and a value that is not a number at all.
      await field.fill("3601");
      await expect(page.locator("[data-testid='fleet-error-heartbeatSec']")).toBeVisible();
      await field.fill("soon");
      await expect(page.locator("[data-testid='fleet-error-heartbeatSec']")).toContainText(/Whole numbers|정수만/);

      // ⚠ THE CONTROL for the refusal itself: an in-range value has to go through,
      // otherwise this spec would pass against a screen that never saves anything.
      await field.fill(String(target));
      await expect(page.locator("[data-testid='fleet-error-heartbeatSec']")).toHaveCount(0);
      await expect(save).toBeEnabled();
      await save.click();

      await expect.poll(() => bodies.length, { message: "the save never left the browser" }).toBe(1);
      // Exactly one key: the one that was typed over. Not fourteen.
      expect(bodies[0]).toEqual({ heartbeatSec: target });
    } finally {
      await request.dispose();
    }
  });

  test("[TC-PDCOORD-135] how long notes are kept is a field of the stored history, and says what fewer days delete", async ({ page, playwright, baseURL, e2eState }) => {
    const request = await playwright.request.newContext({ baseURL, storageState: e2eState });
    try {
      const baseline = (await (await request.get("/api/fleet/settings")).json()) as Record<string, unknown>;
      expect(baseline.sessionNoteRetentionDays).toEqual(expect.any(Number));
      const bodies: Record<string, unknown>[] = [];
      await page.route("**/api/fleet/settings", async (route) => {
        if (route.request().method() !== "PUT") return continueRoute(route);
        const sent = route.request().postDataJSON() as Record<string, unknown>;
        bodies.push(sent);
        return route.fulfill({ json: { ...baseline, ...sent } });
      });
      await ready(page, "/settings");
      const field = page.getByTestId("fleet-group-history").getByTestId("fleet-field-sessionNoteRetentionDays");
      await expect(field).toHaveValue(String(baseline.sessionNoteRetentionDays));
      await expect(page.getByTestId("fleet-bounds-sessionNoteRetentionDays")).toContainText("90");
      await expect(page.getByTestId("fleet-notes-kept")).toHaveCount(0);
      await field.fill("91");
      await expect(page.getByTestId("fleet-error-sessionNoteRetentionDays")).toBeVisible();
      await expect(page.getByTestId("settings-save")).toBeDisabled();
      await field.fill("0");
      await expect(page.getByTestId("fleet-notes-kept")).toContainText(text("en", "notes.keepZero"));
      await page.getByTestId("settings-save").click();
      await expect.poll(() => bodies).toEqual([{ sessionNoteRetentionDays: 0 }]);
    } finally {
      await request.dispose();
    }
  });

  test("[TC-PDWEB-025] arming host deletion needs the days typed, and names what it would take", { tag: "@exclusive" }, async ({
    page,
    playwright,
    baseURL,
    e2eState,
  }) => {
    /**
     * `staleHostRetentionDays` is the one setting on this page that destroys something:
     * the delete cascades to the host's agent tokens, enrollment codes, services and
     * collected history, and that machine is refused until somebody registers it again
     * and re-runs the installer. So arming it is a typed confirmation over a list of the
     * machines the window would take today — the same shape as the bulk delete, where
     * what you can be wrong about is a COUNT rather than a name.
     *
     * ⚠ NOTHING IS EVER ARMED AGAINST THE REAL FLEET HERE. The PUT is intercepted, so
     * the 30 typed below never reaches the server; the one value this spec does write
     * is 3650 (ten years), which the sweep cannot act on, and it is put back in
     * `finally`.
     */
    const request = await playwright.request.newContext({ baseURL, storageState: e2eState });
    try {
      await request.put("/api/fleet/settings", { data: { staleHostRetentionDays: 0 } });
      const baseline = (await (await request.get("/api/fleet/settings")).json()) as Record<string, unknown>;

      const bodies: Record<string, unknown>[] = [];
      await page.route("**/api/fleet/settings", async (route) => {
        if (route.request().method() !== "PUT") return continueRoute(route);
        const sent = route.request().postDataJSON() as Record<string, unknown>;
        bodies.push(sent);
        return route.fulfill({ json: { ...baseline, ...sent } });
      });

      const hosts = [
        mockHost("mock-live", daysAgoIso(0)),
        mockHost("mock-quiet-40d", daysAgoIso(40)),
        // Registered, never enrolled. The server's `lastSeenAt < cutoff` cannot match a
        // NULL, so this row is never swept however long it sits there.
        mockHost("mock-never", null),
      ];
      /**
       * ⚠ COUNTED, not looked at. The route intercepts the shell's POLL and not the
       * server render, so the at-risk list is computed from the real fleet until the
       * first poll lands — and this screen shows no host list to watch for it in. The
       * dashboard is deliberately not visited with a fabricated fleet either: its grid
       * is hydrated against the host list, and a slot whose host is absent is dropped.
       */
      let polls = 0;
      await page.route("**/api/hosts", (route) => {
        polls += 1;
        return route.fulfill({ json: hosts });
      });

      await ready(page, "/settings?tab=sweep");
      await expect
        .poll(() => polls, { message: "the fabricated fleet never reached the browser" })
        .toBeGreaterThan(0);

      await page.locator("[data-testid='fleet-field-staleHostRetentionDays']").fill("30");
      await expect(page.locator("[data-testid='settings-save']")).toBeEnabled();
      await clickUntil(page, "[data-testid='settings-save']", page.locator("[data-testid='fleet-sweep-confirm']"));

      // The click did not save; it asked.
      expect(bodies, "the sweep was armed without a confirmation").toHaveLength(0);

      const details = page.locator("[data-testid='fleet-sweep-confirm-details']");
      await expect(details).toContainText("mock-quiet-40d");
      // ⚠ THE CONTROL for the list: a dialog that named every host would be no more
      // informative than a count. Neither of these is going anywhere at 30 days.
      await expect(details).not.toContainText("mock-live");
      await expect(details).not.toContainText("mock-never");

      const confirm = page.locator("[data-testid='fleet-sweep-confirm-confirm']");
      await expect(confirm).toBeDisabled();
      // The wrong number does not arm it — otherwise the gate is a second button
      // wearing a text field.
      await page.locator("[data-testid='fleet-sweep-confirm-input']").fill("7");
      await expect(confirm).toBeDisabled();
      await page.locator("[data-testid='fleet-sweep-confirm-input']").fill("30");
      await expect(confirm).toBeEnabled();
      await confirm.click();

      await expect.poll(() => bodies.length, { message: "the confirmed save never left" }).toBe(1);
      expect(bodies[0]).toEqual({ staleHostRetentionDays: 30 });

      /**
       * ⚠ THE CONTROL that matters most: turning deletion OFF is NOT gated.
       *
       * A confirmation on every write would pass everything above while making a
       * destructive setting harder to switch off than on. The fleet is armed at 3650
       * days — long enough that the sweep cannot act on it — and clearing it to 0 has
       * to save straight away.
       */
      await request.put("/api/fleet/settings", { data: { staleHostRetentionDays: 3650 } });
      bodies.length = 0;
      // The dialog consumes its deep link, so a reload would land on the bare dashboard;
      // open the sweep settings again to read the server's value afresh.
      await ready(page, "/settings?tab=sweep");
      await expect(page.locator("[data-testid='fleet-field-staleHostRetentionDays']")).toHaveValue("3650");
      await page.locator("[data-testid='fleet-field-staleHostRetentionDays']").fill("0");
      await page.locator("[data-testid='settings-save']").click();

      await expect.poll(() => bodies.length, { message: "turning the sweep off was blocked" }).toBe(1);
      expect(bodies[0]).toEqual({ staleHostRetentionDays: 0 });
      await expect(page.locator("[data-testid='fleet-sweep-confirm']")).toHaveCount(0);
    } finally {
      // Back to OFF whatever happened above: leaving the suite's fleet armed would let a
      // later run delete rows nobody pointed at.
      await request.put("/api/fleet/settings", { data: { staleHostRetentionDays: 0 } });
      await request.dispose();
    }
  });
});
