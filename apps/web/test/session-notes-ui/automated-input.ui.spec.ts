import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { everyKind, hostSays, serve, shownAutomation, type Server, type Switches } from "./server";
import type { HostState } from "./shell.svelte";

/** What a person sees of automated input being on by default: a session's two switches, and the organization's. */
const SIZES = { wide: { width: 1440, height: 900 }, phone: { width: 390, height: 844 } } as const;
const DEFAULT: Switches = { enabled: true, enabledFrom: "organization", wakeOnNotes: true, wakeOnNotesFrom: "organization" };
const LEASE = { leaseId: "l1", expiresAt: "2026-12-19T03:00:00.000Z", intervenedAt: null };
/** Switched on by hand, in the pane menu or by `pdmux-agent`. */
const BY_HAND: Switches = { ...DEFAULT, enabledFrom: "session" };
type Words = {
  pdmux: { pane: { automation: { allow: string; unread: string; byDefault: string; held: Record<"serverOff" | "paused", string>; wake: { allow: string; what: string; needs: string } } } };
  dash: { helpFor: string; fleet: { inputHeld: Record<"serverOff" | "paused", string>; field: Record<string, { label: string; hint?: string; warning?: string; needs?: string }> } };
};
const words = (lang: string): Words => JSON.parse(readFileSync(new URL(`../../src/lib/i18n/catalogs/app/${lang}.json`, import.meta.url), "utf8")) as Words;

const host = (server: Pick<Server, "automation">, more: object = {}): HostState => ({ session: { activity: { state: "idle", profile: "claude" }, automation: { ...shownAutomation(server), lease: null, pending: null, ...more } } }) as unknown as HostState;
const badge = (page: Page): Locator => page.locator("[data-pdmux-automation]");
const input = (page: Page): Locator => page.locator("[data-pdmux-automation-switch]");
const wake = (page: Page): Locator => page.locator("[data-pdmux-wake-switch]");

async function shot(page: Page, name: string): Promise<void> {
  if (!process.env.SHOTS) return;
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) });
}
async function openMenu(page: Page): Promise<void> {
  await page.locator("[data-pdmux-pane-more]").click();
  await expect(page.getByTestId("pane-actions-menu")).toBeVisible();
}

for (const [size, viewport] of Object.entries(SIZES)) {
  test(`[TC-PDAUTO-482] a session nobody decided for shows both switches on and no badge, at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const server = await serve(page, everyKind(), { automation: DEFAULT });
    await page.goto(`/?part=pane&host=${encodeURIComponent(JSON.stringify(host(server)))}`);
    await expect(page.locator("[data-pdmux-pane-more]")).toBeVisible();
    await expect(badge(page)).toHaveCount(0);
    await openMenu(page);
    await expect(input(page)).toHaveAttribute("aria-checked", "true");
    await expect(wake(page)).toHaveAttribute("aria-checked", "true");
    await shot(page, `auto-default-${size}`);
    // Switched off there: both show off, and still no badge.
    await input(page).click();
    await expect.poll(() => server.writes.map((write) => write.body)).toEqual([{ backend: "tmux", tmuxId: "$3", enabled: false }]);
    await hostSays(page, host(server));
    await openMenu(page);
    await expect(input(page)).toHaveAttribute("aria-checked", "false");
    await expect(wake(page)).toHaveAttribute("aria-checked", "false");
    await expect(badge(page)).toHaveCount(0);
    await shot(page, `auto-off-${size}`);
  });
}

for (const [size, viewport] of Object.entries(SIZES)) {
  for (const lang of ["en", "ko"]) {
    test(`[TC-PDAUTO-487] a session its host has not reported yet shows neither switch as off, at ${viewport.width}px in ${lang}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      const server = await serve(page, everyKind(), { automation: DEFAULT });
      // Opened a moment ago: the host's last report names other sessions.
      await page.goto(`/?part=pane&lang=${lang}&host=${encodeURIComponent(JSON.stringify({ session: { tmuxId: "$9" } }))}`);
      await openMenu(page);
      for (const item of [input(page), wake(page)]) {
        await expect(item).toHaveAttribute("aria-checked", "mixed");
        await expect(item).toHaveAttribute("aria-disabled", "true");
      }
      await expect(badge(page)).toHaveCount(0);
      await shot(page, `auto-unread-${size}-${lang}`);
      // Why is behind the circled i of each row, not a sentence in the menu, and a screen reader has it with the item.
      const { dash, pdmux: { pane: { automation: copy } } } = words(lang);
      const menu = page.getByTestId("pane-actions-menu");
      const said = page.getByTestId("info-hint-content");
      expect(await menu.innerText()).not.toContain(copy.unread);
      for (const [item, label, texts] of [[wake(page), copy.wake.allow, [copy.wake.what, copy.unread]], [input(page), copy.allow, [copy.unread]]] as const) {
        expect(await item.evaluate((one) => document.getElementById(one.getAttribute("aria-describedby")!)?.textContent)).toBe(texts.join(" "));
        await page.getByRole("menuitem", { name: dash.helpFor.replace("{topic}", label), exact: true }).click();
        for (const text of texts) await expect(said).toContainText(text);
        await shot(page, `auto-unread-${label === copy.allow ? "input" : "wake"}-${size}-${lang}`);
        await page.keyboard.press("Escape");
        await expect(said).toHaveCount(0);
        await expect(menu).toBeVisible();
      }
      expect(await menu.getByTestId("info-hint").count()).toBe(2);
      // The report that names it, switched on by hand: both as they stand, and they can be changed.
      await hostSays(page, host({ automation: BY_HAND }));
      for (const item of [input(page), wake(page)]) {
        await expect(item).toHaveAttribute("aria-checked", "true");
        await expect(item).not.toHaveAttribute("aria-disabled", "true");
      }
      // The reason is gone, and with it the circled i that had nothing else to say, which had the focus. The keys still work.
      await expect(page.getByTestId("pane-actions-menu").getByTestId("info-hint")).toHaveCount(1);
      await expect(input(page)).not.toHaveAttribute("aria-describedby", /./);
      await page.keyboard.press("End");
      expect(await page.evaluate(() => document.activeElement?.getAttribute("role"))).toMatch(/^menuitem/);
    });
  }
}

test("[TC-PDAUTO-482] what holds the session or waits for it still has its badge", async ({ page }) => {
  const server = await serve(page, everyKind(), { automation: DEFAULT });
  for (const [state, more] of [["leased", { lease: LEASE }], ["pending", { pending: { id: "d", action: "send", status: "queued" } }], ["intervened", { lease: { ...LEASE, intervenedAt: "2026-12-19T02:00:00.000Z" } }]] as const) {
    await page.goto(`/?part=pane&host=${encodeURIComponent(JSON.stringify(host(server, more)))}`);
    await expect(badge(page)).toHaveAttribute("data-pdmux-automation", state);
  }
});

for (const [size, viewport] of Object.entries(SIZES)) {
  for (const lang of ["en", "ko"]) {
    test(`[TC-PDAUTO-481] the shared settings have the two defaults, on at first and saved apart, at ${viewport.width}px in ${lang}`, async ({ page }) => {
      await page.setViewportSize(viewport);
      const server = await serve(page, everyKind());
      await page.goto(`/?part=fleet&lang=${lang}`);
      await page.getByTestId("fleet-tab-automation").click();
      const { field } = words(lang).dash.fleet;
      // Waking first: without automated input it wakes nobody, and cannot be changed.
      for (const [id, key] of [["fleet-wake-on-notes-default", "wakeOnNotesDefault"], ["fleet-automated-input-default", "automatedInputDefault"]] as const) {
        const box = page.getByTestId(id);
        await expect(box).toBeChecked();
        await expect(page.getByLabel(field[key]!.label, { exact: true }).first()).toBeVisible();
        // What input can do once it is allowed is drawn; what waking does is behind the circled i.
        const { label, hint, warning } = field[key]!;
        const card = page.getByTestId("fleet-group-automation");
        if (warning) await expect(card.getByText(warning)).toBeVisible();
        if (hint) {
          await card.getByRole("button", { name: label }).click();
          await expect(page.getByTestId("info-hint-content")).toHaveText(hint);
        }
        await shot(page, `fleet-${key}-${size}-${lang}`);
        await page.keyboard.press("Escape");
        await box.uncheck();
        await page.getByTestId("fleet-save").click();
        await expect.poll(() => server.writes.at(-1)).toEqual({ method: "PUT", path: "/fleet/settings", body: { [key]: false } });
        await expect(box).not.toBeChecked();
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await shot(page, `fleet-off-${size}-${lang}`);
    });
  }
}

test("[TC-PDAUTO-481] a member sees the two and changes neither, and a server without them shows none", async ({ page }) => {
  await serve(page, everyKind());
  await page.goto("/?part=fleet&member");
  await page.getByTestId("fleet-tab-automation").click();
  await expect(page.getByTestId("fleet-automated-input-default")).toBeDisabled();
  await expect(page.getByTestId("fleet-wake-on-notes-default")).toBeDisabled();
  await page.goto("/?part=fleet&older");
  await page.getByTestId("fleet-tab-automation").click();
  await expect(page.getByTestId("fleet-automation-paused")).toBeVisible();
  await expect(page.getByTestId("fleet-automated-input-default")).toHaveCount(0);
  await expect(page.getByTestId("fleet-wake-on-notes-default")).toHaveCount(0);
});

const pane = (automation: Switches, query = ""): string => `/?part=pane${query}&host=${encodeURIComponent(JSON.stringify(host({ automation })))}`;
/** What a screen reader reads with a menu item, and what the circled i of its row shows. */
async function explained(page: Page, item: Locator, lang: string, label: string): Promise<string | null> {
  const help = page.getByRole("menuitem", { name: words(lang).dash.helpFor.replace("{topic}", label), exact: true });
  const id = await item.getAttribute("aria-describedby");
  if (!id) {
    await expect(help).toHaveCount(0);
    return null;
  }
  const read = await page.evaluate((one) => document.getElementById(one)?.textContent ?? "", id);
  await help.click();
  await expect(page.getByTestId("info-hint-content")).toBeVisible();
  expect((await page.getByTestId("info-hint-content").innerText()).replace(/\s+/g, " ").trim()).toBe(read.replace(/\s+/g, " ").trim());
  return read;
}
const put = async (page: Page): Promise<void> => {
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("info-hint-content")).toHaveCount(0);
};
const VIEWS = [["1440", 1440, "ko", ""], ["1440", 1440, "en", "&dark"], ["390", 390, "en", ""], ["390", 390, "ko", "&dark"], ["320", 320, "ko", ""]] as const;

for (const [name, width, lang, dark] of VIEWS) {
  test(`[TC-PDWEB-542] a session on by the default says that a workflow picking by itself passes it over, and one switched on by hand does not, ${name} ${lang}${dark}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    const server = await serve(page, everyKind(), { automation: DEFAULT });
    const copy = words(lang).pdmux.pane.automation;
    await page.goto(pane(DEFAULT, `&lang=${lang}${dark}`));
    await openMenu(page);
    await expect(input(page)).toHaveAttribute("aria-checked", "true");
    // No sentence in the menu itself: it stands behind the circled i of the row.
    expect(await page.getByTestId("pane-actions-menu").innerText()).not.toContain(copy.byDefault);
    expect(await explained(page, input(page), lang, copy.allow)).toBe(copy.byDefault);
    await shot(page, `pane-default-${name}-${lang}${dark ? "-dark" : ""}`);
    await put(page);
    // Off and on again, as it says: that is by hand, and there is nothing left to say.
    await input(page).click();
    await expect.poll(() => server.writes.at(-1)?.body).toEqual({ backend: "tmux", tmuxId: "$3", enabled: false });
    await hostSays(page, host({ automation: { ...BY_HAND, enabled: false } }));
    await openMenu(page);
    expect(await explained(page, input(page), lang, copy.allow)).toBeNull();
    await input(page).click();
    await expect.poll(() => server.writes.at(-1)?.body).toEqual({ backend: "tmux", tmuxId: "$3", enabled: true });
    await hostSays(page, host({ automation: BY_HAND }));
    await openMenu(page);
    await expect(input(page)).toHaveAttribute("aria-checked", "true");
    expect(await explained(page, input(page), lang, copy.allow)).toBeNull();
  });

  for (const why of ["serverOff", "paused"] as const) {
    test(`[TC-PDWEB-543] a pane menu shows no tick where nothing goes in, and says why, ${why} ${name} ${lang}${dark}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      const server = await serve(page, everyKind(), { automation: BY_HAND });
      const copy = words(lang).pdmux.pane.automation;
      await page.goto(pane(BY_HAND, `&${why}&lang=${lang}${dark}`));
      await openMenu(page);
      for (const [item, label, texts] of [[wake(page), copy.wake.allow, [copy.wake.what, copy.held[why]]], [input(page), copy.allow, [copy.held[why]]]] as const) {
        await expect(item).toHaveAttribute("aria-checked", "mixed");
        await expect(item).not.toHaveAttribute("aria-disabled", "true");
        expect(await explained(page, item, lang, label)).toBe(texts.join(" "));
        if (label === copy.allow) await shot(page, `pane-${why}-${name}-${lang}${dark ? "-dark" : ""}`);
        await put(page);
      }
      // The session's own switch is still its own: a press turns off what is on.
      await input(page).click();
      await expect.poll(() => server.writes.at(-1)?.body).toEqual({ backend: "tmux", tmuxId: "$3", enabled: false });
      await hostSays(page, host({ automation: { ...BY_HAND, enabled: false, wakeOnNotes: false } }));
      await openMenu(page);
      await expect(input(page)).toHaveAttribute("aria-checked", "false");
    });

    test(`[TC-PDWEB-543] the settings say it in the open, ${why} ${name} ${lang}${dark}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      await serve(page, everyKind());
      await page.goto(`/?part=fleet&${why}&lang=${lang}${dark}`);
      await page.getByTestId("fleet-tab-automation").click();
      const line = page.getByTestId(why === "serverOff" ? "fleet-input-server-off" : "fleet-input-paused");
      await expect(line).toBeVisible();
      await expect(line).toHaveText(words(lang).dash.fleet.inputHeld[why]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await shot(page, `card-${why}-${name}-${lang}${dark ? "-dark" : ""}`);
    });
  }

  test(`[TC-PDWEB-543] waking every session cannot be changed while automated input is off, and says what it needs, ${name} ${lang}${dark}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await serve(page, everyKind());
    await page.goto(`/?part=fleet&lang=${lang}${dark}`);
    await page.getByTestId("fleet-tab-automation").click();
    const { field } = words(lang).dash.fleet;
    const needs = field.wakeOnNotesDefault!.needs!.replace("{setting}", field.automatedInputDefault!.label);
    const wakes = page.getByTestId("fleet-wake-on-notes-default");
    await expect(page.getByTestId("fleet-input-server-off")).toHaveCount(0);
    await expect(page.getByTestId("fleet-input-paused")).toHaveCount(0);
    await expect(wakes).toBeEnabled();
    await expect(page.getByTestId("fleet-wake-on-notes-default-needs")).toHaveCount(0);
    await page.getByTestId("fleet-automated-input-default").uncheck();
    await expect(wakes).toBeDisabled();
    await expect(page.getByTestId("fleet-wake-on-notes-default-needs")).toHaveText(needs);
    await expect(wakes).toHaveAccessibleDescription(new RegExp(`${needs.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
    await shot(page, `card-wake-needs-${name}-${lang}${dark ? "-dark" : ""}`);
    await page.getByTestId("fleet-automated-input-default").check();
    await expect(wakes).toBeEnabled();
  });
}

test("[TC-PDWEB-543] an older server that says nothing of a session's switches: both are off, and can be switched on", async ({ page }) => {
  const server = await serve(page, everyKind(), { automation: DEFAULT });
  await page.goto(`/?part=pane&host=${encodeURIComponent(JSON.stringify({ session: { activity: { state: "idle", profile: "claude" } } }))}`);
  await openMenu(page);
  await expect(input(page)).toHaveAttribute("aria-checked", "false");
  await expect(input(page)).not.toHaveAttribute("aria-disabled", "true");
  await input(page).click();
  await expect.poll(() => server.writes.at(-1)?.body).toEqual({ backend: "tmux", tmuxId: "$3", enabled: true });
});
