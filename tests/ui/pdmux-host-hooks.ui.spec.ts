import { expect, test, type Page } from "../helpers/pdmux-test";
import { ready } from "../helpers/hydration";
import { boxFacts, expectViewportBound } from "../helpers/geometry";
import { mockHost, type MockHost } from "../helpers/fleet";

/**
 * Whether a host's coding CLIs have the hooks workflows rely on, as the screen says it
 * (issue #65). The fleet is mocked: the real agents of this stack report whatever their own
 * home holds, and the states below need `partial`, `absent` and a CLI that is not there.
 *
 * ⚠ WRITTEN AGAINST THE MARKUP, NOT YET RUN. The first run is the proof; until then the only
 * things measured were static stand-ins of these components.
 */

const NAME = "hooks-build-runner-eu-central-1-ephemeral-gpu-0042-internal";

const BEHIND = {
  checkedAt: Math.floor(Date.now() / 1000),
  programs: [
    { id: "claude", state: "partial", found: 8, expected: 10, version: "2.1.346" },
    { id: "codex", state: "absent", found: 0, expected: 8, version: "0.175.0" },
    { id: "opencode", state: "installed", version: "1.19.6" },
  ],
};
const OK = { checkedAt: BEHIND.checkedAt, programs: [{ id: "claude", state: "installed", found: 10, expected: 10, version: "2.1.346" }] };

const behind = mockHost(NAME, { hookState: BEHIND, aiPrograms: null });
const installed = mockHost("hooks-ok", { hookState: OK, aiPrograms: null });
const unknown = mockHost("hooks-unknown", { hookState: null });
const never = mockHost("hooks-never", { lastSeenAt: null, online: false, connected: false, agentVersion: null, agentVersionState: "unknown", hookState: BEHIND });
const away = mockHost("hooks-away", { online: false, connected: false, hookState: BEHIND });

async function fleet(page: Page, hosts: MockHost[]): Promise<void> {
  await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: hosts }) : route.fallback()));
  for (const host of hosts) {
    await page.route(`**/api/hosts/${String(host.id)}**`, (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const path = new URL(route.request().url()).pathname;
      return route.fulfill({ json: path.endsWith(`/hosts/${String(host.id)}`) ? host : [] });
    });
  }
}

test.describe("[TC-PDWEB-169] the host screen's Hooks block", () => {
  test("[TC-PDWEB-169] says each program's state, events and version, and gives the command with a copy control", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => undefined);
    await page.setViewportSize({ width: 1440, height: 900 });
    await fleet(page, [behind]);
    await ready(page, `/hosts/${String(behind.id)}`);

    const card = page.getByTestId("host-hooks");
    await expect(card).toBeVisible();
    const rows = card.getByTestId("host-hook");
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0)).toContainText("Incomplete");
    await expect(rows.nth(0)).toContainText("8 of 10 events");
    await expect(rows.nth(0)).toContainText("2.1.346");
    await expect(rows.nth(1)).toContainText("Not installed");
    await expect(rows.nth(2)).toContainText("Installed");
    await expect(card.getByTestId("host-hooks-command")).toHaveText("pdmux-agent hooks install");

    // The copy control is a mouse-sized button here and carries the command to the clipboard.
    await card.getByTestId("host-hooks-copy").click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("pdmux-agent hooks install");

    // Nothing is cut or pushed off the card, and the long host name does not break the page.
    await expectViewportBound(page);
    const box = await boxFacts(card);
    expect(box.width).toBeGreaterThan(300);
  });

  test("[TC-PDWEB-169] says nothing is missing for an installed host and keeps the command away", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await fleet(page, [installed]);
    await ready(page, `/hosts/${String(installed.id)}`);
    await expect(page.getByTestId("host-hooks").getByTestId("host-hook")).toHaveCount(1);
    await expect(page.getByTestId("host-hooks-fix")).toHaveCount(0);
  });

  test("[TC-PDWEB-169] says an agent that never reported has not reported, not that hooks are missing", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await fleet(page, [unknown]);
    await ready(page, `/hosts/${String(unknown.id)}`);
    await expect(page.getByTestId("host-hooks-checked")).toContainText("has not reported");
    await expect(page.getByTestId("host-hook")).toHaveCount(0);
    await expect(page.getByTestId("host-hooks-fix")).toHaveCount(0);
  });

  test("[TC-PDWEB-170] on a touch phone the copy control is 44px and the block stays inside the screen", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await fleet(page, [behind]);
    await ready(page, `/hosts/${String(behind.id)}`);
    const copy = page.getByTestId("host-hooks-copy");
    await expect(copy).toBeVisible();
    const size = await copy.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      return { width: rect.width, height: rect.height, coarse: matchMedia("(pointer: coarse)").matches };
    });
    // Only meaningful on a touch project: a mouse project keeps the 28px button.
    test.skip(!size.coarse, "this project has a fine pointer");
    expect(size.width).toBeGreaterThanOrEqual(44);
    expect(size.height).toBeGreaterThanOrEqual(44);
    await expectViewportBound(page);
  });
});

test.describe("[TC-PDWEB-171] the hosts table chip", () => {
  test("[TC-PDWEB-171] shows one chip for a connected host that is behind, and nothing for the others", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await fleet(page, [behind, installed, unknown, never, away]);
    await ready(page, "/hosts");
    await expect(page.getByRole("row").filter({ hasText: "hooks-ok" })).toBeVisible();

    const chips = page.locator("[data-pdmux-hook-chip]:visible");
    await expect(chips).toHaveCount(1);
    await expect(chips.first()).toContainText("Hooks: Not installed");
    // Installed, unknown, never connected and away: no chip, and no word either.
    for (const label of ["hooks-ok", "hooks-unknown", "hooks-never", "hooks-away"]) {
      await expect(page.getByRole("row").filter({ hasText: label }).locator("[data-pdmux-hook-chip]")).toHaveCount(0);
    }
  });

  test("[TC-PDWEB-171] draws the chip once per row at both widths, and a table of nothing but chips stays inside the screen", async ({ page }) => {
    const rows = Array.from({ length: 8 }, (_, index) => mockHost(`hooks-row-${index}-${NAME}`, { hookState: BEHIND, aiPrograms: null }));
    await fleet(page, rows);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await ready(page, "/hosts");
      await expect(page.locator("[data-pdmux-hook-chip]:visible")).toHaveCount(rows.length);
      await expectViewportBound(page);
    }
  });
});

test.describe("[TC-PDWEB-172] the home host card chip", () => {
  test("[TC-PDWEB-172] shows the same chip for a connected host that is behind, and none otherwise", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await fleet(page, [behind, installed, unknown, never, away]);
    await ready(page, "/");
    await expect(page.getByTestId("home-hosts-list")).toBeVisible();
    await expect(page.getByTestId("home-host-hooks")).toHaveCount(1);
    await expect(page.getByTestId("home-host-hooks")).toContainText("Hooks: Not installed");
  });

  test("[TC-PDWEB-172] on a phone the chip sits on the row's second line and the host name keeps its room", async ({ page }) => {
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 800 });
      await fleet(page, [behind, installed]);
      await ready(page, "/");
      const rows = page.locator("[data-pdmux-home-host]");
      const chip = page.getByTestId("home-host-hooks");
      await expect(chip).toHaveCount(1);
      const name = rows.filter({ has: chip }).locator("span.truncate").first();
      const plain = rows.filter({ hasNot: chip }).locator("span.truncate").first();
      const [nameBox, chipBox, plainBox] = [await name.boundingBox(), await chip.boundingBox(), await plain.boundingBox()];
      // Below the name, not beside it, and the name is as wide as a host's with no chip.
      expect(chipBox!.y).toBeGreaterThanOrEqual(nameBox!.y + nameBox!.height - 1);
      expect(nameBox!.width).toBeGreaterThanOrEqual(plainBox!.width - 1);
      await expectViewportBound(page);
    }
  });
});
