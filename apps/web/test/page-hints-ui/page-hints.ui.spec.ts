import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { serve } from "./server";

/**
 * The settings window's and the hosts', machines' and terminals' explanations behind a circled i, drawn in a browser:
 * which text went, which stayed, that the circled i sits beside what it explains, and that nobody loses the text.
 */
type Lang = "en" | "ko";
type Catalogue = { [key: string]: Catalogue | string };
const CATALOGUES = Object.fromEntries((["en", "ko"] as const).map((lang) => [lang, JSON.parse(readFileSync(new URL(`../../src/lib/i18n/catalogs/app/${lang}.json`, import.meta.url), "utf8")) as Catalogue])) as Record<Lang, Catalogue>;
const VALUES: Record<string, string> = { minutes: "15", team: "Platform", sec: "120", name: "build-01", count: "2" };
function say(lang: Lang, key: string, values: Record<string, string> = VALUES): string {
  const text = key.split(".").reduce<Catalogue | string>((at, part) => (at as Catalogue)[part]!, CATALOGUES[lang]);
  if (typeof text !== "string") throw new Error(`no text: ${key}`);
  return text.replace(/\{(\w+)\}/g, (_, name: string) => values[name] ?? `{${name}}`);
}

interface Place {
  name: string;
  query: string;
  /** What has to be pressed before the texts are there. */
  open?: (page: Page, lang: Lang) => Promise<void>;
  /** Each circled i: the text it sits beside, and what it says. */
  hints: [label: string, ...texts: string[]][];
  /** Drawn on the page. */
  stays?: string[];
  /** Fields and dialogs a screen reader still reads with their explanation: role, name, the text. */
  read?: [role: "textbox" | "dialog" | "combobox" | "menuitem" | "switch" | "checkbox" | "group", name: string, text: string][];
}
const press = (testId: string) => async (page: Page): Promise<void> => page.getByTestId(testId).click();

const SETTINGS: Place[] = [
  { name: "notifications", query: "part=settings&tab=notifications", hints: [["personalNotices.tab", "personalNotices.operator"], ["personalNotices.bell", "personalNotices.bellHelp"]],
    stays: ["personalNotices.device", "personalNotices.kinds.waiting.label", "personalNotices.kinds.finished.label", "personalNotices.kinds.note.label", "personalNotices.kinds.approval.label", "personalNotices.kinds.program.label"],
    read: [["switch", "personalNotices.bell", "personalNotices.bellHelp"]] },
  { name: "terminal", query: "part=settings&tab=terminal", hints: [["desktop.preferences.terminal", "settingsDialog.browserScope"]] },
  { name: "terminal-desktop", query: "part=settings&tab=terminal&desktop", hints: [["desktop.preferences.terminal", "desktop.preferences.scope"]] },
  { name: "fleet", query: "part=settings&tab=fleet",
    hints: [["dash.fleet.title", "dash.fleet.subtitle", "dash.fleet.scopeNote"], ["dash.fleet.group.cadence.title", "dash.fleet.group.cadence.blurb"], ["dash.fleet.field.probeTimeoutMs.label", "dash.fleet.field.probeTimeoutMs.why"],
      ["dash.fleet.group.history.title", "dash.fleet.group.history.blurb"], ["dash.fleet.field.sessionNoteRetentionDays.label", "dash.fleet.field.sessionNoteRetentionDays.why"],
      ["dash.fleet.field.agentAutoUpdate.label", "dash.fleet.field.agentAutoUpdate.hint"], ["dash.fleet.group.hooks.title", "dash.fleet.group.hooks.blurb"], ["dash.fleet.field.agentHooks.label", "dash.fleet.field.agentHooks.hint"]],
    stays: ["dash.fleet.appliesNow", "dash.fleet.field.agentAutoUpdate.warning", "dash.fleet.field.agentHooks.warning"],
    read: [["textbox", "dash.fleet.field.probeTimeoutMs.label", "dash.fleet.field.probeTimeoutMs.why"], ["checkbox", "dash.fleet.field.agentHooks.label", "dash.fleet.field.agentHooks.hint"], ["checkbox", "dash.fleet.field.agentHooks.label", "dash.fleet.field.agentHooks.warning"]] },
  { name: "fleet-limits", query: "part=settings&tab=fleet", open: press("fleet-tab-limits"), hints: [["dash.fleet.group.caps.title", "dash.fleet.group.caps.blurb"], ["dash.fleet.group.workflows.title", "dash.fleet.group.workflows.blurb"], ["dash.fleet.group.lists.title", "dash.fleet.group.lists.blurb"]], stays: ["dash.fleet.listHint"],
    read: [["textbox", "dash.fleet.field.gitRoots.label", "dash.fleet.listHint"]] },
  { name: "fleet-access", query: "part=settings&tab=fleet", open: press("fleet-tab-access"), hints: [["dash.fleet.group.access.title", "dash.fleet.group.access.blurb"]], stays: ["dash.fleet.field.mcpUserTokens.warning"],
    read: [["checkbox", "dash.fleet.field.mcpUserTokens.label", "dash.fleet.field.mcpUserTokens.warning"]] },
  { name: "fleet-automation", query: "part=settings&tab=fleet", open: press("fleet-tab-automation"),
    hints: [["dash.fleet.group.automation.title", "dash.fleet.group.automation.blurb"], ["dash.fleet.field.wakeOnNotesDefault.label", "dash.fleet.field.wakeOnNotesDefault.hint"], ["dash.fleet.field.automationPaused.label", "dash.fleet.field.automationPaused.hint"]],
    stays: ["dash.fleet.field.automatedInputDefault.warning"],
    read: [["checkbox", "dash.fleet.field.automatedInputDefault.label", "dash.fleet.field.automatedInputDefault.warning"], ["checkbox", "dash.fleet.field.wakeOnNotesDefault.label", "dash.fleet.field.wakeOnNotesDefault.hint"]] },
  { name: "fleet-sweep", query: "part=settings&tab=fleet", open: press("fleet-tab-sweep"), hints: [["dash.fleet.title", "dash.fleet.subtitle"]], stays: ["dash.fleet.field.staleHostRetentionDays.why", "dash.fleet.sweep.offNote"],
    read: [["textbox", "dash.fleet.field.staleHostRetentionDays.label", "dash.fleet.field.staleHostRetentionDays.why"]] },
  { name: "access", query: "part=settings&tab=access", hints: [["dash.mcpTokens.title", "dash.mcpTokens.blurb"], ["keyPermissions.title", "keyPermissions.about", "keyPermissions.ends"]], stays: ["keyPermissions.noKey"] },
  { name: "ai-programs", query: "part=settings&tab=aiPrograms", hints: [["ais.title", "ais.description"], ["ais.lists.heading", "ais.lists.help"], ["aiPrograms.title", "aiPrograms.description"]] },
  { name: "http-connections", query: "part=settings&tab=httpConnections", hints: [["httpConnections.title", "httpConnections.description"]] },
  { name: "host-credentials", query: "part=settings&tab=hostCredentials", hints: [["hostCredentials.title", "hostCredentials.description"]], stays: ["hostCredentials.empty"] },
  { name: "host-credential-file", query: "part=settings&tab=hostCredentials", open: async (page) => { await press("host-credential-add")(page); await press("host-credential-kind-file")(page); },
    hints: [["hostCredentials.form.path", "hostCredentials.form.pathAccess"]], stays: ["hostCredentials.form.pathFormat", "hostCredentials.form.replaceWarning", "hostCredentials.form.readersBody", "hostCredentials.form.readersOutput"],
    read: [["textbox", "hostCredentials.form.path", "hostCredentials.form.pathAccess"], ["textbox", "hostCredentials.form.path", "hostCredentials.form.pathFormat"]] },
  { name: "host-credential-login", query: "part=settings&tab=hostCredentials", open: async (page) => { await press("host-credential-add")(page); await press("host-credential-kind-login")(page); },
    hints: [["hostCredentials.form.login", "hostCredentials.form.loginHelp"]], stays: ["hostCredentials.form.billing"] },
  { name: "host-credential-sign-in", query: "part=settings&tab=hostCredentials", open: press("host-credential-sign-in"), hints: [["hostCredentials.signIn.title", "hostCredentials.signIn.help"]] },
  { name: "connection", query: "part=settings&tab=connection&desktop", hints: [["desktop.title", "desktop.localDescription"]] },
  { name: "ai-program-dialog", query: "part=program", hints: [["aiPrograms.dialog.titleNew", "aiPrograms.dialog.description"], ["aiPrograms.dialog.exitText", "aiPrograms.dialog.exitTextHint"], ["aiPrograms.dialog.detection", "aiPrograms.dialog.detectionHint"]],
    stays: ["aiPrograms.dialog.idBuiltin", "aiPrograms.dialog.exitTextEmpty", "aiPrograms.dialog.detectionFormat"],
    read: [["dialog", "aiPrograms.dialog.titleNew", "aiPrograms.dialog.description"], ["textbox", "aiPrograms.dialog.exitText", "aiPrograms.dialog.exitTextHint"], ["textbox", "aiPrograms.dialog.exitText", "aiPrograms.dialog.exitTextEmpty"], ["group", "aiPrograms.dialog.detection", "aiPrograms.dialog.detectionHint"]] },
  { name: "http-connection-dialog", query: "part=connection", hints: [["httpConnections.dialog.titleNew", "httpConnections.dialog.description"], ["httpConnections.dialog.kind", "httpConnections.dialog.kindHint"], ["httpConnections.dialog.baseUrl", "httpConnections.dialog.baseUrlHint"]],
    stays: ["httpConnections.dialog.headers"],
    read: [["dialog", "httpConnections.dialog.titleNew", "httpConnections.dialog.description"], ["textbox", "httpConnections.dialog.baseUrl", "httpConnections.dialog.baseUrlHint"]] },
  { name: "ai-program-in-window", query: "part=settings&tab=aiPrograms", open: press("ai-program-add"), hints: [["aiPrograms.dialog.titleNew", "aiPrograms.dialog.description"], ["aiPrograms.dialog.exitText", "aiPrograms.dialog.exitTextHint"]], stays: ["aiPrograms.dialog.idBuiltin"] },
  { name: "http-connection-in-window", query: "part=settings&tab=httpConnections", open: press("http-connection-add"), hints: [["httpConnections.dialog.titleNew", "httpConnections.dialog.description"], ["httpConnections.dialog.baseUrl", "httpConnections.dialog.baseUrlHint"]] },
  { name: "cloudflare", query: "part=cloudflare", hints: [["dash.cloudflare.title", "dash.cloudflare.subtitle", "dash.cloudflare.dedicatedTunnelNote"], ["dash.cloudflare.apiToken", "dash.cloudflare.tokenHelp"]], stays: ["dash.cloudflare.permissions"],
    read: [["textbox", "dash.cloudflare.apiToken", "dash.cloudflare.tokenHelp"], ["textbox", "dash.cloudflare.apiToken", "dash.cloudflare.permissions"]] },
  { name: "notify-events", query: "part=events", hints: [["notifyEvents.title", "notifyEvents.intro"]] },
];

const HOSTS: Place[] = [
  { name: "power-menu", query: "part=power", open: async (page) => page.locator("[data-pdmux-vm-phase]").click(), hints: [["vm.action.hibernate", "vm.hint.hibernate"]], stays: ["vm.action.shutdown", "vm.action.reboot", "vm.hint.stop", "vm.hint.reset"],
    read: [["menuitem", "vm.action.hibernate", "vm.hint.hibernate"]] },
  { name: "host-machine", query: "part=host", hints: [["vm.action.hibernate", "vm.hint.hibernate"], ["dash.hooks.title", "dash.hooks.hint"]], stays: ["vm.reenroll.hint", "dash.gitRoots.missingHint", "dash.gitRoots.pendingHint", "dash.hosts.moveAction"] },
  { name: "host-ports", query: "part=host", open: press("service-add"), hints: [["dash.ports.showFolded", "dash.ports.foldedNote"]], stays: ["dash.ports.pickTitle"] },
  { name: "host-token", query: "part=host", open: press("token-mint"), hints: [["dash.tokens.expiryLabel", "dash.tokens.expiryHint"]], stays: ["dash.tokens.expiryEnds"],
    read: [["combobox", "dash.tokens.expiryLabel", "dash.tokens.expiryHint"], ["combobox", "dash.tokens.expiryLabel", "dash.tokens.expiryEnds"]] },
  { name: "host-edit", query: "part=edit", hints: [["dash.hosts.address", "dash.hosts.addressHint"]], stays: ["dash.hosts.addressFormat"],
    read: [["textbox", "dash.hosts.address", "dash.hosts.addressHint"], ["textbox", "dash.hosts.address", "dash.hosts.addressFormat"]] },
  { name: "vm-providers", query: "part=providers", hints: [["vm.settings.title", "vm.settings.description"]], stays: ["vm.settings.inUse"] },
  { name: "vm-provider-form", query: "part=providers", open: async (page) => { for (const id of ["vm-provider-add", "vm-p-perm-toggle", "vm-p-defaults-toggle", "vm-p-advanced-toggle"]) await page.getByTestId(id).click(); },
    hints: [["vm.settings.form.titleNew", "vm.settings.form.required"], ["vm.settings.form.sleepTag", "vm.settings.form.sleepTagTip"], ["vm.settings.form.backup", "vm.settings.form.backupTip"], ["vm.settings.form.enrollUrl", "vm.settings.form.enrollUrlTip"]],
    stays: ["vm.settings.form.fullCloneNeeded", "vm.settings.form.disk", "vm.settings.form.nodeFor", "vm.settings.form.storage", "vm.settings.form.pool", "vm.settings.perm.note"],
    read: [["dialog", "vm.settings.form.titleNew", "vm.settings.form.required"]] },
  { name: "team-shares", query: "part=shares", hints: [["teamShares.teamTitle", "teamShares.managerNote"], ["teamShares.mineTitle", "teamShares.mineSubtitle"]] },
  { name: "commit-dock", query: "part=commits", hints: [["dash.git.remoteTitle", "dash.git.remoteNote"]], stays: ["dash.git.remoteFetch"] },
  { name: "seen-overlaps", query: "part=seen", hints: [["claims.seenTitle", "claims.seenNote"]] },
  { name: "session-rename", query: "part=rename", hints: [["sessionRename.title", "sessionRename.programsHelp"]], stays: ["sessionRename.description", "sessionRename.hint"],
    read: [["dialog", "sessionRename.title", "sessionRename.programsHelp"], ["dialog", "sessionRename.title", "sessionRename.description"]] },
  { name: "pane-labels", query: "part=presentation", hints: [["terminalPresentation.title", "terminalPresentation.description"]],
    read: [["dialog", "terminalPresentation.title", "terminalPresentation.description"]] },
  { name: "phone-layouts", query: "part=layouts", open: press("phone-session-button"), hints: [["dash.layouts.title", "dash.layouts.phoneHint"]] },
];

const help = (page: Page, lang: Lang, label: string): Locator =>
  page.getByRole("button", { name: say(lang, "dash.helpFor", { topic: say(lang, label) }), exact: true }).or(page.getByRole("menuitem", { name: say(lang, "dash.helpFor", { topic: say(lang, label) }), exact: true }));
const content = (page: Page): Locator => page.getByTestId("info-hint-content");

async function show(page: Page, place: Place, lang: Lang, more = ""): Promise<string[]> {
  const unknown = await serve(page);
  await page.goto(`/?${place.query}&lang=${lang}${more}`);
  await place.open?.(page, lang);
  await expect(help(page, lang, place.hints[0]![0])).toBeVisible();
  return unknown;
}

/** What a person sees: the text of every element that is drawn, with what only a screen reader gets left out. */
const drawn = (page: Page): Promise<string> =>
  page.evaluate(() => {
    const out: string[] = [];
    for (const element of document.body.querySelectorAll<HTMLElement>("*")) {
      const own = [...element.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE).map((node) => node.textContent!.trim()).join(" ").trim();
      const box = element.getBoundingClientRect();
      if (own && box.width > 1 && box.height > 1 && getComputedStyle(element).visibility !== "hidden" && !["SCRIPT", "STYLE"].includes(element.tagName)) out.push(own);
    }
    return out.join("\n").replace(/\s+/g, " ");
  });

/** Every circled i: how far it is from the end of what it explains, its size, and what it lies on. */
interface Spot { name: string; row: boolean; gap: number; off: number; width: number; height: number; outside: boolean; on: string[]; group: string }
const spots = (page: Page): Promise<Spot[]> =>
  page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("[data-testid='info-hint']")].filter((button) => button.getClientRects().length > 0).map((button) => {
      const box = button.getBoundingClientRect();
      // The text it explains is the last one drawn before it.
      const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let label: Text | null = null;
      while (walk.nextNode()) {
        const node = walk.currentNode as Text;
        if (!(button.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_PRECEDING)) break;
        const own = node.parentElement!.getBoundingClientRect();
        if (node.textContent!.trim() && own.width > 1 && own.height > 1 && !node.parentElement!.closest(".sr-only, style, script")) label = node;
      }
      const range = document.createRange();
      range.selectNodeContents(label!);
      // A button is explained as a whole, and an inline element has no width of its own to end at.
      const pressed = label!.parentElement!.closest("button");
      let holder: HTMLElement = pressed ?? label!.parentElement!;
      while (getComputedStyle(holder).display === "inline") holder = holder.parentElement!;
      const own = holder.getBoundingClientRect();
      const line = pressed ? own : range.getBoundingClientRect();
      // A label of two lines takes the width it is given, and the circled i stands at the end of that.
      const end = new Set([...range.getClientRects()].map((one) => Math.round(one.top))).size > 1 ? own.right : Math.min(line.right, own.right);
      const group = button.closest("[data-slot='card'], [data-slot='collapsible'], [role='menu'], [data-testid^='team-shares-'], [data-slot='dialog-content'], [data-slot='sheet-content']");
      /** What of it a person sees: a field scrolled under a window's head is not there. */
      const seen = (element: Element): { left: number; right: number; top: number; bottom: number } => {
        const { left, right, top, bottom } = element.getBoundingClientRect();
        const part = { left, right, top, bottom };
        for (let up = element.parentElement; up; up = up.parentElement) {
          if (getComputedStyle(up).overflowY === "visible") continue;
          const frame = up.getBoundingClientRect();
          part.top = Math.max(part.top, frame.top);
          part.bottom = Math.min(part.bottom, frame.bottom);
        }
        return part;
      };
      const on = [...document.querySelectorAll<HTMLElement>("button, a, input, textarea, h1, h2, h3, label, p")]
        .filter((other) => !other.contains(button) && !button.contains(other) && !other.closest(".sr-only") && (!group || group.contains(other)))
        .filter((other) => { const b = seen(other); return b.right - b.left > 1 && Math.min(b.right, box.right) - Math.max(b.left, box.left) > 1 && Math.min(b.bottom, box.bottom) - Math.max(b.top, box.top) > 1; })
        .map((other) => (other.ariaLabel ?? other.textContent ?? other.id).trim().slice(0, 40));
      return {
        name: button.ariaLabel ?? "",
        // In a menu it ends its item's row, whatever the length of the name.
        row: button.getAttribute("role") === "menuitem",
        gap: box.left + box.width / 2 - 8 - end, off: box.top + box.height / 2 - (line.top + line.height / 2), width: box.width, height: box.height,
        outside: box.left < 0 || box.right > innerWidth + 0.5, on, group: group ? `${group.getAttribute("data-testid") ?? group.getAttribute("data-slot")}#${[...document.querySelectorAll("*")].indexOf(group)}` : "page",
      };
    }),
  );

async function shot(page: Page, name: string): Promise<void> {
  if (!process.env.SHOTS) return;
  await page.waitForTimeout(350);
  await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) });
}

/** The texts went behind the circled i, word for word; what a person needs is drawn; the circled i is beside its label. */
async function moved(page: Page, place: Place, lang: Lang): Promise<void> {
  const unknown = await show(page, place, lang);
  const before = await drawn(page);
  for (const [label, ...texts] of place.hints) for (const key of texts) expect(before, `${place.name}: ${key} is still drawn`).not.toContain(say(lang, key));
  for (const key of place.stays ?? []) expect(before, `${place.name}: ${key} is not drawn`).toContain(say(lang, key));
  for (const spot of await spots(page)) {
    if (!spot.row) expect(spot.gap, `${place.name}: ${spot.name} is not beside its label`).toBeLessThanOrEqual(24);
    expect(spot.gap, `${place.name}: ${spot.name} lies on its label`).toBeGreaterThanOrEqual(0);
    expect(Math.abs(spot.off), `${place.name}: ${spot.name} is off the line`).toBeLessThanOrEqual(5);
    expect(spot.on, `${place.name}: ${spot.name} lies on something`).toEqual([]);
  }
  await shot(page, `${place.name}-1440-${lang}`);
  for (const [label, ...texts] of place.hints) {
    await help(page, lang, label).first().click();
    for (const key of texts) await expect(content(page), `${place.name}: ${label}`).toContainText(say(lang, key));
    await shot(page, `${place.name}-1440-${lang}-open`);
    await help(page, lang, label).first().click();
    await page.mouse.move(0, 0);
    await expect(content(page)).toHaveCount(0);
  }
  expect(unknown, `${place.name}: requests the fixture does not answer`).toEqual([]);
}

test.describe("the settings window", () => {
  test.use({ viewport: { width: 1440, height: 900 } });
  for (const lang of ["en", "ko"] as const) for (const place of SETTINGS) test(`[TC-PDWEB-509] ${place.name} (${lang}): the explanation is behind the circled i, what a person needs is drawn`, async ({ page }) => moved(page, place, lang));

  test("[TC-PDWEB-509] the five kinds of notifications have one line each and no circled i of their own", async ({ page }) => {
    await show(page, SETTINGS[0]!, "en");
    for (const kind of ["waiting", "finished", "note", "approval", "program"]) {
      const row = page.locator(`[data-notice-kind='${kind}']`);
      await expect(row.getByTestId("info-hint")).toHaveCount(0);
      await expect(row.locator("p")).toHaveCount(0);
    }
  });

  test("[TC-PDWEB-509] an explanation left open does not follow to the next tab", async ({ page }) => {
    await show(page, SETTINGS.find((one) => one.name === "access")!, "en");
    await help(page, "en", "dash.mcpTokens.title").click();
    await expect(content(page)).toBeVisible();
    await page.getByTestId("settings-tab-aiPrograms").click();
    await expect(help(page, "en", "ais.title")).toBeVisible();
    await expect(content(page)).toHaveCount(0);
  });
});

test.describe("hosts, machines, terminals and home", () => {
  test.use({ viewport: { width: 1440, height: 900 } });
  for (const lang of ["en", "ko"] as const) for (const place of HOSTS) test(`[TC-PDWEB-510] ${place.name} (${lang}): the explanation is behind the circled i, what a person needs is drawn`, async ({ page }) => moved(page, place, lang));

  test("[TC-PDWEB-510] before a machine sleeps, restarts or loses its power, the dialog still says what happens", async ({ page }) => {
    const said: Record<string, string[]> = { hibernate: ["vm.hint.hibernate"], reboot: [], stop: ["vm.hint.stop"] };
    for (const [action, keys] of Object.entries(said)) {
      await show(page, HOSTS[0]!, "en");
      await page.locator(`[data-pdmux-vm-action='${action}']`).click();
      const dialog = page.getByTestId("vm-power-confirm");
      await expect(dialog).toContainText("1 terminal connections");
      for (const key of keys) await expect(dialog).toContainText(say("en", key));
      await expect(dialog).not.toContainText("..");
    }
  });
});

test("[TC-PDWEB-512] a screen reader still reads every field and dialog with the explanation that went", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  for (const lang of ["en", "ko"] as const)
    for (const place of [...SETTINGS, ...HOSTS].filter((one) => one.read)) {
      await show(page, place, lang);
      for (const [role, name, text] of place.read!) {
        const named = page.getByRole(role, { name: new RegExp(`^${say(lang, name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) }).first();
        const described = await named.evaluate((element) => (element.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean).map((id) => document.getElementById(id)?.textContent ?? `no element #${id}`).join(" "));
        expect.soft(described.replace(/\s+/g, " "), `${place.name} (${lang}): ${name}`).toContain(say(lang, text));
      }
    }
});

test("[TC-PDWEB-512] a window opens on what the person came for, not on the circled i of its title", async ({ page }) => {
  for (const name of ["ai-program-dialog", "http-connection-dialog", "host-token", "host-edit", "vm-provider-form", "session-rename", "pane-labels"]) {
    const place = [...SETTINGS, ...HOSTS].find((one) => one.name === name)!;
    await show(page, name === "vm-provider-form" ? { ...place, open: press("vm-provider-add") } : place, "en");
    await page.waitForTimeout(300);
    await expect(content(page), name).toHaveCount(0);
    expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid")), name).not.toBe("info-hint");
  }
});

for (const [width, lang, dark] of [[1440, "en", ""], [1440, "ko", "&dark"], [390, "ko", ""], [390, "en", ""], [320, "ko", ""], [320, "en", ""]] as const)
  test(`[TC-PDWEB-540] the window of transfers says in the open how long one is kept and what a cancel leaves, ${width} ${lang}${dark}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await serve(page);
    await page.goto(`/?part=transfers&lang=${lang}${dark}`);
    await press("transfers-summary")(page, lang);
    const window = page.getByTestId("transfers-dialog");
    // ⚠ NOT `toBeVisible`: what only a screen reader gets is a 1px box, and that counts as visible.
    await expect(window).toBeVisible();
    expect(await drawn(page)).toContain(say(lang, "dash.files.transfers.retention"));
    await expect(window).toHaveAccessibleDescription(say(lang, "dash.files.transfers.retention"));
    await expect(window.getByTestId("info-hint")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    await shot(page, `transfers-${width}-${lang}${dark ? "-dark" : ""}`);
  });

async function onPhone(browser: Browser, width: number, more: (page: Page, place: Place, lang: Lang) => Promise<void>): Promise<void> {
  for (const lang of ["en", "ko"] as const) {
    const context = await browser.newContext({ viewport: { width, height: width === 320 ? 568 : 844 }, hasTouch: true, isMobile: true, locale: "en-US", timezoneId: "UTC", baseURL: "http://127.0.0.1:5243" });
    const page = await context.newPage();
    for (const place of [...SETTINGS, ...HOSTS]) {
      await show(page, place, lang);
      await more(page, place, lang);
    }
    await context.close();
  }
}

test("[TC-PDWEB-513] on a 320px phone every circled i takes a fingertip, stays in the window and lies on nothing", async ({ browser }) => {
  test.setTimeout(300_000);
  await onPhone(browser, 320, async (page, place, lang) => {
    const found = await spots(page);
    expect.soft(found.length, place.name).toBeGreaterThan(0);
    for (const spot of found) {
      const what = `${place.name} (${lang}): ${spot.name}`;
      expect.soft(Math.min(spot.width, spot.height), `${what} is under 44px`).toBeGreaterThanOrEqual(44);
      expect.soft(spot.outside, `${what} is outside the window`).toBe(false);
      expect.soft(spot.on, `${what} lies on something`).toEqual([]);
      expect.soft(Math.abs(spot.off), `${what} is off its line`).toBeLessThanOrEqual(6);
      if (!spot.row) expect.soft(spot.gap, `${what} is not beside its label`).toBeLessThanOrEqual(30);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `${place.name} scrolls sideways`).toBeLessThanOrEqual(0);
    const wide = await page.evaluate(() => [...document.querySelectorAll("[data-slot='dialog-content'], [data-slot='sheet-content'], [data-slot='card']")].filter((box) => box.scrollWidth > box.clientWidth).map((box) => box.getAttribute("data-testid") ?? box.textContent!.trim().slice(0, 40)));
    expect.soft(wide, `${place.name} (${lang}): wider than its window`).toEqual([]);
    await shot(page, `${place.name}-320-${lang}`);
    const [label, ...texts] = place.hints[0]!;
    await help(page, lang, label).first().tap();
    await expect(content(page), `${place.name} (${lang})`).toContainText(say(lang, texts[0]!));
    const box = (await content(page).boundingBox())!;
    expect.soft(box.x, `${place.name} (${lang}): the text is cut at the left`).toBeGreaterThanOrEqual(0);
    expect.soft(box.x + box.width, `${place.name} (${lang}): the text is cut at the right`).toBeLessThanOrEqual(320);
  });
});

test("[TC-PDWEB-515] no card, dialog, fold or menu of these pages has more than three circled i's", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  for (const place of [...SETTINGS, ...HOSTS]) {
    await show(page, place, "en");
    const groups = new Map<string, string[]>();
    for (const spot of await spots(page)) groups.set(spot.group, [...(groups.get(spot.group) ?? []), spot.name]);
    for (const [group, names] of groups) expect.soft(names.length, `${place.name}, ${group}: ${names.join(", ")}`).toBeLessThanOrEqual(3);
  }
});

test("pictures of the changed places", async ({ browser, page }) => {
  test.skip(!process.env.SHOTS, "SHOTS=<folder> keeps pictures");
  test.setTimeout(300_000);
  await onPhone(browser, 390, async (phone, place, lang) => shot(phone, `${place.name}-390-${lang}`));
  await page.setViewportSize({ width: 1440, height: 900 });
  for (const name of ["ai-program-dialog", "host-machine", "fleet", "fleet-automation"]) {
    await show(page, [...SETTINGS, ...HOSTS].find((one) => one.name === name)!, "en", "&dark");
    await shot(page, `${name}-1440-en-dark`);
  }
});
