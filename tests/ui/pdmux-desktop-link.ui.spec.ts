import { expect, test } from "../helpers/pdmux-test";
import { mockAppearance } from "../helpers/appearance";
import type { Page } from "@playwright/test";
import { text } from "../helpers/catalogue";
import { mockHost } from "../helpers/fleet";
import views from "../helpers/desktop-shared-views.json";

/**
 * A computer that runs the desktop app and is signed in to this server appears here as a
 * "desktop-shared" host. It can be reached three ways (its own agent, the running app, neither) and
 * the list, the detail and the address say which.
 *
 * The three views are real: `helpers/desktop-shared-views.json` is what `DesktopRouter.views` returns
 * for each case (a small script around `apps/api/src/desktop/desktop-router.spec.ts`'s fixture).
 * (`origin.link` comes from the same view builder, with each state stubbed as in `[TC-PDDESKTOP-040]`.)
 */
type View = Record<string, unknown> & { id: string; label: string; origin: Record<string, unknown> };
const ID = { direct: "00000000-0000-4000-8000-0000000d0001", app: "00000000-0000-4000-8000-0000000d0002", waiting: "00000000-0000-4000-8000-0000000d0003", blocked: "00000000-0000-4000-8000-0000000d0004", appBlocked: "00000000-0000-4000-8000-0000000d0005", offline: "00000000-0000-4000-8000-0000000d0006" };
type Case = keyof typeof ID;
function view(which: Case, id: string = ID[which]): View {
  const base = views[which] as View;
  return { ...mockHost(`Studio Mac ${which}`), ...base, id, label: `Studio Mac ${which}`, lastSeenAt: "2026-12-10T09:00:00Z" };
}
const WORDS: Record<Case, { en: string; link: string }> = {
  direct: { en: "connected", link: "host-direct-block" },
  app: { en: "connected", link: "host-direct-block" },
  waiting: { en: "Desktop app not running", link: "host-direct-block" },
  blocked: { en: "Direct link blocked", link: "host-direct-allow" },
  appBlocked: { en: "connected", link: "host-direct-allow" },
  offline: { en: "disconnected", link: "host-direct-block" },
};

test.describe("desktop-shared hosts say how they are reached", () => {
  test.use({ viewport: { width: 1440, height: 900 } });

  test("[TC-PDHOST-046] the hosts table says one word per case, quietly when the app is away", async ({ page }) => {
    await mockAppearance(page, { theme: "light", locale: "en" });
    const fleet = (Object.keys(ID) as Case[]).map((which) => view(which));
    await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: fleet }) : route.fallback()));
    await page.goto("/hosts");
    // The first paint is the server's list; wait for a row only the mocked response has.
    await expect(page.getByTestId("host-open-Studio Mac blocked")).toBeVisible({ timeout: 15_000 });
    const danger = await page.evaluate(() => {
      const probe = document.createElement("span");
      probe.className = "text-status-danger";
      document.body.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    });
    for (const which of Object.keys(ID) as Case[]) {
      const cell = page.getByTestId(`host-state-Studio Mac ${which}`);
      await expect(cell).toContainText(WORDS[which].en);
      const colors = await cell.evaluate((element) => [...element.querySelectorAll("span")].map((span) => getComputedStyle(span).color));
      for (const color of colors) expect(color, `${which} is drawn in the failure colour`).not.toBe(danger);
    }
    // The quiet cases are not "disconnected 3d", and their dot is the dashed "nobody is asking" ring.
    // The computer being off is an ordinary disconnected host, not a missing app.
    await expect(page.getByTestId("host-state-Studio Mac offline")).toContainText(/disconnected/);
    await expect(page.locator(`[data-pdmux-host-row='${ID.offline}'] [data-testid='reach-dot']`)).toHaveAttribute("data-reach", "offline");
    await expect(page.locator(`[data-pdmux-host-row='${ID.appBlocked}'] [data-testid='reach-dot']`)).toHaveAttribute("data-reach", "online");
    for (const which of ["waiting", "blocked"] as Case[]) {
      await expect(page.getByTestId(`host-state-Studio Mac ${which}`)).not.toContainText(/disconnected/i);
      await expect(page.locator(`[data-pdmux-host-row='${ID[which]}'] [data-testid='reach-dot']`)).toHaveAttribute("data-reach", "unknown");
    }
    await expect(page.locator(`[data-pdmux-host-row='${ID.direct}'] [data-testid='reach-dot']`)).toHaveAttribute("data-reach", "online");
    await page.screenshot({ path: shot("table-en-light-1440") });
  });

  for (const which of Object.keys(ID) as Case[]) {
    test(`[TC-PDHOST-047] the host detail of the ${which} case has its word, sentence and address hint`, async ({ page, playwright, baseURL, e2eState }) => {
      await mockAppearance(page, { theme: "light", locale: "en" });
      const real = await throwaway(playwright, baseURL, e2eState);
      try {
        const shown = view(which, real.id);
        await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: [shown] }) : route.fallback()));
        await page.goto(`/hosts/${real.id}`);
        await expect(page.getByTestId("host-state")).toHaveText(which === "offline" ? /^disconnected / : WORDS[which].en, { timeout: 15_000 });
        const sentence = page.getByTestId("host-link");
        await expect(sentence).toHaveAttribute("data-pdmux-link", which);
        const expected = { direct: "stays reachable when the desktop app is closed", app: "drops when the app quits", waiting: "desktop app is not running", blocked: "blocked by a fleet manager", appBlocked: "only while the app runs", offline: "may be off, asleep or without network" }[which];
        await expect(sentence).toContainText(expected);
        await expect(sentence).toContainText(which === "direct" ? /own agent/ : which === "offline" ? /agent is not connected/ : which === "appBlocked" ? /blocked by a fleet manager/ : which === "blocked" ? /allows it again|allow/i : /app's settings can keep it connected/);
        // Settings are locked, with the reason, exactly while the desktop app is away.
        await expect(page.getByTestId("host-settings-locked")).toHaveCount(which === "app" || which === "appBlocked" ? 0 : 1);
        // The address carries the hint, and it names the direction of the connection.
        await expect(page.getByTestId("host-address")).toHaveText("192.0.2.23");
        const hint = page.getByTestId("host-facts").getByTestId("info-hint");
        await hint.click();
        await expect(page.getByTestId("info-hint-content")).toContainText("The server never connects to it");
        await expect(page.getByTestId("info-hint-content")).toContainText("agent connects to the server");
        if (which === "waiting") {
          const danger = await page.getByTestId("host-state").evaluate((element) => getComputedStyle(element).color);
          const probe = await page.evaluate(() => {
            const span = document.createElement("span");
            span.className = "text-status-danger";
            document.body.append(span);
            const color = getComputedStyle(span).color;
            span.remove();
            return color;
          });
          expect(danger).not.toBe(probe);
        }
        await page.screenshot({ path: shot(`detail-${which}-en-light-1440`) });
      } finally {
        await real.remove();
      }
    });
  }

  test("[TC-PDHOST-048] a fleet manager blocks and allows the direct connection", async ({ page, playwright, baseURL, e2eState }) => {
    await mockAppearance(page, { theme: "light", locale: "en" });
    const real = await throwaway(playwright, baseURL, e2eState);
    try {
      let current: Case = "direct";
      let reads = 0;
      const bodies: unknown[] = [];
      await page.route("**/api/hosts", (route) => {
        if (route.request().method() !== "GET") return route.fallback();
        reads += 1;
        return route.fulfill({ json: [view(current, real.id)] });
      });
      await page.route(`**/api/hosts/${real.id}/desktop-link`, (route) => {
        bodies.push(route.request().postDataJSON());
        current = (route.request().postDataJSON() as { allowed: boolean }).allowed ? "offline" : "blocked";
        return route.fulfill({ status: 204 });
      });
      await page.goto(`/hosts/${real.id}`);
      await expect(page.getByTestId("host-direct-link")).toHaveAttribute("data-pdmux-direct", "connected", { timeout: 15_000 });
      // Not a filled primary button, and a confirm in front of the destructive action.
      const block = page.getByTestId("host-direct-block");
      await expect(block).toHaveText("Disconnect and block");
      await expect(block).not.toHaveClass(/bg-primary|bg-destructive/);
      await block.click();
      await expect(page.getByTestId("host-direct-block-confirm")).toBeVisible();
      expect(bodies, "nothing is sent before the confirm").toEqual([]);
      await page.screenshot({ path: shot("block-confirm-en-light-1440") });
      const readsBefore = reads;
      await page.getByTestId("host-direct-block-confirm").getByRole("button", { name: "Disconnect and block" }).click();
      await expect(page.getByTestId("host-direct-link")).toHaveAttribute("data-pdmux-direct", "blocked");
      expect(bodies).toEqual([{ allowed: false }]);
      expect(reads, "the view is read again after the action").toBeGreaterThan(readsBefore);
      await expect(page.getByTestId("host-state")).toHaveText("Direct link blocked");
      await page.screenshot({ path: shot("blocked-en-light-1440") });
      // Allowing again needs no confirm.
      const allow = page.getByTestId("host-direct-allow");
      await expect(allow).not.toHaveClass(/bg-primary|bg-destructive/);
      await allow.click();
      await expect(page.getByTestId("host-direct-link")).toHaveAttribute("data-pdmux-direct", "ready");
      expect(bodies).toEqual([{ allowed: false }, { allowed: true }]);
    } finally {
      await real.remove();
    }
  });

  test("[TC-PDHOST-049] Korean, dark: the three states read in plain words", async ({ page, playwright, baseURL, e2eState }) => {
    await korean(page, "dark", baseURL);
    const real = await throwaway(playwright, baseURL, e2eState);
    try {
      const fleet = (Object.keys(ID) as Case[]).map((which) => view(which, which === "waiting" ? real.id : ID[which]));
      await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: fleet }) : route.fallback()));
      await page.goto("/hosts");
      await expect(page.getByTestId("host-open-Studio Mac blocked")).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId("host-state-Studio Mac waiting")).toHaveText(text("ko", "hostsPage.link.waiting"));
      await expect(page.getByTestId("host-state-Studio Mac blocked")).toHaveText(text("ko", "hostsPage.link.blocked"));
      await expect(page.getByTestId("host-state-Studio Mac offline")).toContainText(text("ko", "shellNav.list.disconnected", { age: "" }).trim());
      await page.screenshot({ path: shot("table-ko-dark-1440") });
      await page.goto(`/hosts/${real.id}`);
      await expect(page.getByTestId("host-state")).toHaveText(text("ko", "hostsPage.link.waiting"), { timeout: 15_000 });
      await expect(page.getByTestId("host-settings-locked")).toContainText(text("ko", "hostsPage.link.settingsLocked"));
      await page.screenshot({ path: shot("detail-waiting-ko-dark-1440") });
    } finally {
      await real.remove();
    }
  });
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("[TC-PDHOST-050] the address hint opens on a tap and stays open", async ({ page, playwright, baseURL, e2eState }) => {
    await korean(page, "dark", baseURL);
    const real = await throwaway(playwright, baseURL, e2eState);
    try {
      const shown = view("waiting", real.id);
      await page.route("**/api/hosts", (route) => (route.request().method() === "GET" ? route.fulfill({ json: [shown] }) : route.fallback()));
      await page.goto(`/hosts/${real.id}`);
      await expect(page.getByTestId("host-state")).toHaveText(text("ko", "hostsPage.link.waiting"), { timeout: 15_000 });
      await page.getByTestId("host-facts").getByTestId("info-hint").tap();
      const content = page.getByTestId("info-hint-content");
      await expect(content).toContainText(text("ko", "hostsPage.link.addressHint").split(". ")[1] ?? "");
      await page.waitForTimeout(1500);
      await expect(content).toBeVisible();
      const box = await content.boundingBox();
      expect(box && box.x >= 0 && box.x + box.width <= 390, "the hint fits the phone").toBe(true);
      await page.screenshot({ path: shot("detail-waiting-ko-dark-390") });
    } finally {
      await real.remove();
    }
  });
});

/** The language is the `locale` cookie; the shared appearance record is only mocked for the theme. */
async function korean(page: Page, theme: "light" | "dark", baseURL: string | undefined): Promise<void> {
  await mockAppearance(page, { theme, locale: "ko" });
  await page.context().addCookies([{ name: "locale", value: "ko", url: baseURL ?? "" }]);
}

function shot(name: string): string {
  const dir = process.env.E2E_SHOTS;
  return `${dir ?? "test-results"}/b4-${name}.png`;
}

/** A real host row for the detail page's server-side loader; the browser's list is what is mocked. */
async function throwaway(playwright: import("@playwright/test").PlaywrightWorkerArgs["playwright"], baseURL: string | undefined, state: string): Promise<{ id: string; remove: () => Promise<void> }> {
  const request = await playwright.request.newContext({ baseURL, storageState: state, extraHTTPHeaders: { origin: baseURL ?? "" } });
  const response = await request.post("/api/hosts", { data: { label: `e2e-host-b4-${Date.now().toString().slice(-6)}`, address: "10.9.9.9" } });
  const created = (await response.json()) as { host?: { id: string }; id?: string };
  const id = created.host?.id ?? created.id ?? "";
  return { id, remove: async () => { await request.delete(`/api/hosts/${id}`); await request.dispose(); } };
}
