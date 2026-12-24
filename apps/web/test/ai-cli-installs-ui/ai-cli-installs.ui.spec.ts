import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { FLEET, LONG, TAG } from "../host-credentials-ui/fleet";
import { Installs } from "./server";

/** The versions of the AI CLIs in the settings window: their row, their hosts, and the form that sets them. */
type Lang = "en" | "ko";
type Catalogue = { [key: string]: Catalogue | string };
const CATALOGUES = Object.fromEntries((["en", "ko"] as const).map((lang) => [lang, JSON.parse(readFileSync(new URL(`../../src/lib/i18n/catalogs/app/${lang}.json`, import.meta.url), "utf8")) as Catalogue])) as Record<Lang, Catalogue>;
/** The words at a key below `aiCliInstalls`, with the plural form for `count`. */
function say(lang: Lang, key: string, values: Record<string, string | number> = {}): string {
  const text = `aiCliInstalls.${key}`.split(".").reduce<Catalogue | string>((at, part) => (at as Catalogue)[part]!, CATALOGUES[lang]);
  if (typeof text !== "string") throw new Error(`no text: ${key}`);
  return text
    .replace(/\{count, plural, (?:=1 \{([^}]*)\} )?other \{([^}]*)\}\}/g, (_, one: string | undefined, other: string) => ((values.count === 1 && one) || other).replaceAll("#", String(values.count)))
    .replace(/\{(\w+)\}/g, (whole, name: string) => String(values[name] ?? whole));
}
async function open(page: Page, server: Installs, query = "", lang: Lang = "en"): Promise<void> {
  await server.route(page);
  await page.goto(`/?lang=${lang}${query}`);
  await expect(page.getByTestId("ai-program-row-claude")).toBeVisible();
}
async function shot(page: Page, name: string): Promise<void> {
  if (!process.env.SHOTS) return;
  await page.waitForTimeout(350);
  await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) });
}
/** A row is drawn twice, in its column and below the program on a phone, and one of them is shown. */
const row = (page: Page, id: string): Locator => page.getByTestId(`ai-cli-row-${id}`).filter({ visible: true });
const button = (page: Page, id: string): Locator => page.getByTestId(`ai-cli-open-${id}`).filter({ visible: true });
const on = (page: Page, label: string): Locator => page.getByTestId(`ai-cli-on-${label}`);
const save = (page: Page): Locator => page.getByTestId("ai-cli-save");
async function fill(page: Page, version: string, target: string | null = TAG): Promise<void> {
  await page.locator("#ai-cli-version").fill(version);
  if (!target) return;
  await page.getByTestId("ai-cli-target").click();
  await page.getByRole("option", { name: target, exact: true }).click();
}
const PREVIEW = "POST /ai-cli-installs/preview";
const PUT = "PUT /ai-cli-installs/claude";

test.describe("setting a version", () => {
  for (const lang of ["en", "ko"] as const) {
    test(`[TC-PDWEB-593] the size, the hosts and the check are said before it can be saved (${lang})`, async ({ page }) => {
      const server = new Installs();
      await open(page, server, "", lang);
      await expect(row(page, "claude")).toHaveText(say(lang, "setVersion"));
      await button(page, "claude").click();
      for (const fact of ["own", "shells", "running"]) await expect(page.getByTestId("ai-cli-facts")).toContainText(say(lang, `facts.${fact}`));
      await expect(save(page)).toBeDisabled();
      await fill(page, "2.1.190");
      // Typing asks the vendor nothing.
      await page.waitForTimeout(800);
      expect(server.bodies(PREVIEW)).toEqual([]);
      await expect(save(page)).toBeDisabled();
      await page.getByTestId("ai-cli-check").click();
      const preview = page.getByTestId("ai-cli-preview");
      await expect(preview).toContainText(say(lang, "checks.signature"));
      await expect(preview).toContainText(lang === "en" ? "178 MB – 201 MB" : "178MB – 201MB");
      await expect(preview).toContainText(say(lang, "form.disk"));
      await expect(preview).toContainText(lang === "en" ? "1.5 GB" : "1.5GB");
      await expect(page.getByTestId("ai-cli-reach")).toContainText("30");
      await expect(page.getByTestId("ai-cli-reach")).toContainText("build-01");
      await expect(page.getByTestId("ai-cli-reach")).toContainText(say(lang, "form.reachLater"));
      await expect(page.getByTestId("ai-cli-reach")).not.toContainText("pool-30");
      await page.getByTestId("ai-cli-all-names").click();
      await expect(page.getByTestId("ai-cli-reach")).toContainText("pool-30");
      expect(server.bodies(PUT)).toEqual([]);
      await save(page).click();
      await expect(page.getByTestId("ai-cli-details")).toBeVisible();
      expect(server.bodies(PUT)).toEqual([{ version: "2.1.190", targets: [{ tag: TAG }] }]);
      expect(server.bodies(PREVIEW)).toHaveLength(1);
    });
  }

  test("[TC-PDWEB-593] nothing but what was checked can be saved: an edit, a late answer and a refusal take the answer away", async ({ page }) => {
    const server = new Installs();
    await open(page, server);
    await button(page, "claude").click();
    await fill(page, "2.1.190");
    await page.getByTestId("ai-cli-check").click();
    await expect(save(page)).toBeEnabled();

    await page.locator("#ai-cli-version").fill("2.1.191");
    await expect(save(page)).toBeDisabled();
    await expect(page.getByTestId("ai-cli-reach")).toHaveCount(0);
    // Return in the field checks what is there now, it does not save it.
    await page.locator("#ai-cli-version").press("Enter");
    await expect(save(page)).toBeEnabled();
    expect(server.bodies(PUT)).toEqual([]);
    await page.getByTestId("ai-cli-chosen").getByRole("button").click();
    await expect(save(page)).toBeDisabled();

    // The answer to a question that is no longer the one in the form.
    let answer = (): void => undefined;
    server.hold[PREVIEW] = new Promise((resolve) => { answer = resolve; });
    await page.getByTestId("ai-cli-check").click();
    await expect.poll(() => server.bodies(PREVIEW).length).toBe(3);
    await page.locator("#ai-cli-version").fill("2.1.192");
    answer();
    await expect(page.getByTestId("ai-cli-check")).toBeEnabled();
    await expect(save(page)).toBeDisabled();
    await expect(page.getByTestId("ai-cli-reach")).toHaveCount(0);

    // Changed by somebody else meanwhile: what was shown may not hold any more.
    delete server.hold[PREVIEW];
    await page.getByTestId("ai-cli-check").click();
    server.refuse[PUT] = { status: 409, code: "AI_CLI_CHANGED" };
    await save(page).click();
    await expect(page.getByTestId("ai-cli-failure")).toHaveText(say("en", "errors.AI_CLI_CHANGED"));
    await expect(save(page)).toBeDisabled();
  });

  test("[TC-PDWEB-593] what is wrong is said at its field, and what the vendor or the server refuses in its own words", async ({ page }) => {
    const server = new Installs();
    await open(page, server);
    await button(page, "claude").click();
    const problem = page.getByTestId("ai-cli-problem-version");
    await expect(problem).toHaveCount(0);
    await expect(page.locator("#ai-cli-version-format")).toContainText(say("en", "form.oldest", { oldest: "2.1.118" }));
    for (const [version, code] of [["latest", "AI_CLI_VERSION_INVALID"], ["2.1.117", "AI_CLI_VERSION_TOO_OLD"]] as const) {
      await fill(page, version, null);
      await page.getByTestId("ai-cli-check").click();
      await expect(problem).toHaveText(say("en", `errors.${code}`));
    }
    expect(server.bodies(PREVIEW)).toEqual([]);
    await fill(page, "2.1.190");
    server.refuse[PREVIEW] = { status: 400, code: "AI_CLI_INVALID", details: { problems: [{ field: "targets", code: "AI_CLI_HOST_DESKTOP" }] } };
    await page.getByTestId("ai-cli-check").click();
    await expect(page.getByTestId("ai-cli-problem-targets")).toHaveText(say("en", "errors.AI_CLI_HOST_DESKTOP"));
    for (const code of ["AI_CLI_NOT_VERIFIED", "AI_CLI_VERSION_UNKNOWN", "AI_CLI_SOURCE_UNREACHABLE"]) {
      server.refuse[PREVIEW] = { status: 502, code };
      await page.getByTestId("ai-cli-check").click();
      await expect(page.getByTestId("ai-cli-failure")).toHaveText(say("en", `errors.${code}`));
      await expect(save(page)).toBeDisabled();
    }
  });

  test("[TC-PDWEB-593] a change says what it replaces, which hosts lose it, and that a hash is not a signature", async ({ page }) => {
    const server = new Installs();
    server.install("codex", { version: "0.179.0", targets: [{ hostId: FLEET[30]!.id }], hosts: [server.host("plain-31", { by: "host" })] });
    await open(page, server);
    await button(page, "codex").click();
    await page.getByTestId("ai-cli-change").click();
    await page.getByTestId("ai-cli-chosen").getByRole("button").click();
    await fill(page, "0.180.0");
    await page.getByTestId("ai-cli-check").click();
    await expect(page.getByTestId("ai-cli-preview")).toContainText(say("en", "form.replaces", { version: "0.180.0", before: "0.179.0" }));
    await expect(page.getByTestId("ai-cli-preview")).toContainText(say("en", "checks.digest"));
    await expect(page.getByTestId("ai-cli-dropped")).toHaveText(say("en", "form.dropped", { count: 1, hosts: "plain-31" }));
  });
});

test.describe("how it stands", () => {
  test("[TC-PDWEB-594] every host says its state, the reason, the version it uses and whether it is signed in", async ({ page }) => {
    const server = new Installs();
    server.install("claude", { hosts: [
      server.host("build-01", { signedIn: false, inUse: 2 }), server.host("build-02", { state: "failed", code: "AI_CLI_DISK", version: "2.1.89", tries: 5 }),
      server.host("away-04", { state: "waiting", version: null, tries: 0, signedIn: null }), server.host("off-05", { state: "waiting", version: null, tries: 0, signedIn: null }),
      server.host("pool-06", { state: "failed", code: "AGENT_UPDATE_REQUIRED", version: null, signedIn: null }), server.host("pool-07", { state: "a-state-of-later", signedIn: null }),
      server.host("pool-08", { state: "failed", code: "AI_CLI_DOWNLOAD", version: null, tries: 2, nextTryAt: "2026-12-18T02:00:00Z", signedIn: null }), server.host("pool-09"),
      server.host("pool-10", { state: "downloading", version: null, signedIn: null }),
    ] });
    await open(page, server);
    await expect(row(page, "claude").getByTestId("ai-cli-summary")).toContainText("Failed: 1 of 9");
    await button(page, "claude").click();
    expect(await page.locator("[data-standing]").evaluateAll((rows) => rows.map((one) => (one as HTMLElement).dataset.standing))).toEqual(["failed", "agentUpdate", "retrying", "waiting", "waiting", "downloading", "unknown", "installed", "installed"]);
    await expect(on(page, "build-01")).toContainText(say("en", "row.inUse", { count: 2 }));
    await expect(on(page, "build-02")).toContainText(say("en", "errors.AI_CLI_DISK"));
    await expect(on(page, "build-02")).toContainText(say("en", "row.versionNow", { version: "2.1.89" }));
    await expect(on(page, "away-04")).toContainText(say("en", "row.offline"));
    await expect(on(page, "off-05")).toContainText(say("en", "row.disabled"));
    await expect(on(page, "pool-06")).toContainText(say("en", "errors.AGENT_UPDATE_REQUIRED"));
    await expect(on(page, "pool-07")).toContainText(say("en", "states.unknown"));
    await expect(on(page, "pool-08")).toContainText("Next try:");
    const signedIn = (label: string): Locator => on(page, label).getByTestId("ai-cli-sign-in");
    await expect(signedIn("pool-09")).toHaveText(say("en", "signIn.yes"));
    await expect(signedIn("build-01")).toHaveText(say("en", "signIn.no"));
    await expect(signedIn("pool-07")).toHaveText(say("en", "signIn.unknown"));
    // There is no CLI there that could be signed in.
    await expect(signedIn("away-04")).toHaveCount(0);

    // Trying again does not help an agent that is too old, nor a host where nothing failed.
    await expect(page.getByTestId("ai-cli-retry")).toHaveCount(2);
    await on(page, "build-02").getByTestId("ai-cli-retry").click();
    await expect(on(page, "build-02")).toHaveAttribute("data-standing", "waiting");
    await page.getByTestId("ai-cli-retry-all").click();
    await expect(on(page, "pool-08")).toHaveAttribute("data-standing", "waiting");
    expect(server.bodies("POST /ai-cli-installs/claude/apply")).toEqual([{ hostId: FLEET[1]!.id }, {}]);
  });

  test("[TC-PDWEB-594] while something is under way the hosts are read again; settled, they are not", async ({ page }) => {
    await page.clock.install({ time: new Date("2026-12-18T01:00:10Z") });
    const server = new Installs();
    const [host] = server.install("claude", { hosts: [server.host("build-01", { state: "downloading", version: null, signedIn: null })] }).hosts;
    await open(page, server);
    await button(page, "claude").click();
    await expect(on(page, "build-01")).toHaveAttribute("data-standing", "downloading");
    Object.assign(host!, { state: "installed", version: "2.1.190", signedIn: true });
    await page.clock.runFor(11_000);
    await expect(on(page, "build-01")).toHaveAttribute("data-standing", "installed");
    const reads = server.bodies("GET /ai-cli-installs").length;
    await page.clock.runFor(60_000);
    expect(server.bodies("GET /ai-cli-installs").length).toBe(reads);
  });

  test("[TC-PDWEB-594] who may not manage the hosts reads all of it and has nothing to press; the desktop app has no installs", async ({ page }) => {
    const server = new Installs();
    server.install("claude", { hosts: [server.host("build-01", { state: "failed", code: "AI_CLI_DISK" })] });
    await open(page, server, "&operator");
    await expect(row(page, "codex")).toHaveText(say("en", "none"));
    await expect(button(page, "codex")).toHaveCount(0);
    await button(page, "claude").click();
    await expect(on(page, "build-01")).toContainText(say("en", "errors.AI_CLI_DISK"));
    for (const id of ["ai-cli-retry", "ai-cli-retry-all", "ai-cli-change", "ai-cli-stop"]) await expect(page.getByTestId(id)).toHaveCount(0);

    server.refuse["GET /ai-cli-installs"] = { status: 404, code: "AI_CLI_UNAVAILABLE" };
    await page.goto("/?lang=en&desktop");
    await expect(page.getByTestId("ai-program-row-claude")).toBeVisible();
    await expect(page.getByTestId("ai-cli-row-claude")).toHaveCount(0);
    await expect(page.getByTestId("ai-cli-load-failed")).toHaveCount(0);
  });

  test("[TC-PDWEB-594] giving it up says where it is removed and what stays, and the hosts that have not confirmed remain", async ({ page }) => {
    const server = new Installs();
    server.install("claude", { hosts: [server.host("build-01"), server.host("away-04")] });
    await open(page, server);
    await button(page, "claude").click();
    await page.getByTestId("ai-cli-stop").click();
    const what = page.getByTestId("ai-cli-stop-what");
    for (const text of [say("en", "stop.now", { count: 1 }), say("en", "stop.later", { count: 1 }), say("en", "stop.running"), say("en", "facts.own")]) await expect(what).toContainText(text);
    await shot(page, "stop-en");
    await page.getByTestId("ai-cli-stop-confirm").click();
    await expect(row(page, "claude")).toContainText(say("en", "states.removing"));
    await button(page, "claude").click();
    await expect(page.getByTestId("ai-cli-left")).toHaveText(say("en", "left"));
    await expect(on(page, "away-04")).toContainText(say("en", "row.offlineRemoving"));
  });
});

test("[TC-PDWEB-595] nothing set and not loaded are two pages, and what was read stays when a later read fails", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-12-18T01:00:10Z") });
  const server = new Installs();
  server.refuse["GET /ai-cli-installs"] = { status: 500, code: "INTERNAL" };
  await open(page, server);
  await expect(page.getByTestId("ai-cli-load-failed")).toContainText(say("en", "loadFailed"));
  await expect(page.getByTestId("ai-cli-row-claude")).toHaveCount(0);
  await shot(page, "failed-en");
  server.refuse = {};
  await page.getByRole("button", { name: say("en", "reload") }).click();
  await expect(row(page, "claude")).toHaveText(say("en", "setVersion"));
  await expect(page.getByTestId("ai-cli-load-failed")).toHaveCount(0);
  await shot(page, "nothing-en");

  server.install("claude", { hosts: [server.host("build-01", { state: "waiting", version: null })] });
  await page.reload();
  await button(page, "claude").click();
  server.refuse["GET /ai-cli-installs"] = { status: 500, code: "INTERNAL" };
  await page.clock.runFor(11_000);
  await expect(page.getByTestId("ai-cli-load-failed")).toBeVisible();
  await expect(on(page, "build-01")).toHaveAttribute("data-standing", "waiting");
});

/** Text that is cut or runs out of its box, and controls too small for a finger. */
function faults(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const found: string[] = [];
    if (document.documentElement.scrollWidth > innerWidth) found.push(`page ${document.documentElement.scrollWidth}`);
    const root = document.querySelector("[data-testid=ai-cli-details], [data-testid=ai-cli-form], [data-testid=ai-program-row-claude]")!;
    const box = root.closest("table")?.parentElement ?? root;
    if (box.scrollWidth > box.clientWidth) found.push(`box ${box.scrollWidth} > ${box.clientWidth}`);
    for (const one of box.querySelectorAll<HTMLElement>("p, li, span, dd, dt, h4, button, label")) {
      const { left, right, width, height } = one.getBoundingClientRect();
      if (width === 0 || one.closest(".sr-only")) continue;
      if (left < -0.5 || right > innerWidth + 0.5) found.push(`outside: ${one.textContent?.trim().slice(0, 40)}`);
      if (one.scrollWidth > one.clientWidth + 1 && getComputedStyle(one).overflowX !== "visible") found.push(`cut: ${one.textContent?.trim().slice(0, 40)}`);
      if (one.tagName === "BUTTON" && one.dataset.testid?.startsWith("ai-cli") && matchMedia("(pointer: coarse)").matches && height < 43.5) found.push(`low ${height}: ${one.dataset.testid}`);
    }
    return found;
  });
}

for (const { width, height, touch } of [{ width: 320, height: 568, touch: true }, { width: 390, height: 844, touch: true }, { width: 768, height: 1024, touch: true }, { width: 1120, height: 760, touch: false }, { width: 1440, height: 900, touch: false }]) {
  test.describe(`${width}x${height}`, () => {
    test.use({ viewport: { width, height }, hasTouch: touch, isMobile: touch });
    for (const [lang, dark] of [["en", false], ["ko", false], ["en", true], ["ko", true]] as const) {
      test(`[TC-PDWEB-595] thirty hosts with long names and long reasons are read whole (${lang}${dark ? ", dark" : ""})`, async ({ page }) => {
        const name = (part: string): string => `${part}-${width}-${lang}${dark ? "-dark" : ""}`;
        const server = new Installs();
        server.install("claude", { targets: [{ tag: TAG }, { hostId: FLEET[2]!.id }], hosts: server.everywhere({
          [LONG]: { state: "failed", code: "AI_CLI_DIGEST", version: "2.1.89", tries: 5, inUse: 3, signedIn: false }, "build-02": { state: "failed", code: "AI_CLI_DOWNLOAD", version: null, tries: 2, nextTryAt: "2026-12-18T02:00:00Z" },
          "away-04": { state: "waiting", version: null, tries: 0, signedIn: null }, "pool-06": { state: "failed", code: "AGENT_UPDATE_REQUIRED", version: null }, "pool-07": { signedIn: false }, "pool-08": { signedIn: null },
        }) });
        await open(page, server, dark ? "&dark" : "", lang);
        await expect(row(page, "claude")).toBeVisible();
        await shot(page, name("list"));
        expect(await faults(page)).toEqual([]);
        await button(page, "claude").click();
        await expect(page.locator("[data-standing]")).toHaveCount(30);
        await shot(page, name("details"));
        expect(await faults(page)).toEqual([]);
        await on(page, LONG).scrollIntoViewIfNeeded();
        await shot(page, name("hosts"));
        await expect(on(page, LONG)).toContainText(say(lang, "errors.AI_CLI_DIGEST"));
        await page.getByTestId("ai-cli-change").click();
        await page.locator("#ai-cli-version").fill("2.1.191");
        await page.getByTestId("ai-cli-check").click();
        await page.getByTestId("ai-cli-all-names").click();
        await shot(page, name("form"));
        await page.getByTestId("ai-cli-facts").scrollIntoViewIfNeeded();
        await shot(page, name("form-end"));
        expect(await faults(page)).toEqual([]);
        await expect(save(page)).toBeInViewport({ ratio: 1 });
      });
    }
  });
}

/** One of the AIs that workflows choose by name, as `GET /ais` gives it. */
const AI = {
  id: "id-top", key: "claude-top", kind: "ai", label: "Claude top", enabled: true, spec: { program: "claude", model: "opus" }, revision: 1, programMissing: false,
  workflowCount: 0, inUse: 0, resting: null, createdAt: "2026-12-18T01:00:00Z", updatedAt: "2026-12-18T01:00:00Z",
};
for (const [width, height] of [[320, 568], [1120, 760]] as const) {
  test(`[TC-PDWEB-595] the hosts and the form of a program have the AI tab to themselves, and give it back (${width}x${height})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const server = new Installs();
    server.install("claude", { hosts: server.everywhere() });
    server.ais = [AI];
    await open(page, server);
    const [ais, programs, footer] = [page.getByTestId("ais"), page.getByTestId("ai-programs"), page.getByTestId("settings-footer")];
    const whole = async (): Promise<void> => {
      await expect(ais.getByText("Claude top", { exact: true })).toBeVisible();
      await expect(programs).toBeVisible();
      await expect(footer).toBeVisible();
    };
    /** Only `shown` of the tab, from its top: the way back is in sight, wherever the list was scrolled to. */
    const alone = async (shown: "details" | "form"): Promise<void> => {
      await expect(page.getByTestId(`ai-cli-${shown}`)).toBeVisible();
      await expect(ais).toBeHidden();
      await expect(programs).toBeHidden();
      await expect(page.getByTestId(shown === "form" ? "ai-cli-form-back" : "ai-cli-back")).toBeInViewport({ ratio: 1 });
    };
    await whole();
    await shot(page, `tab-${width}`);
    await button(page, "claude").click();
    await alone("details");
    await expect(footer).toBeVisible();
    await shot(page, `tab-details-${width}`);
    await page.getByTestId("ai-cli-change").click();
    await alone("form");
    await expect(footer).toHaveCount(0);
    await expect(save(page)).toBeInViewport();
    await shot(page, `tab-form-${width}`);
    await page.getByTestId("ai-cli-form-back").click();
    await alone("details");
    await expect(footer).toBeVisible();
    await page.getByTestId("ai-cli-back").click();
    await whole();
    // Where the program is, not at the AIs above it.
    await expect(page.getByTestId("ai-program-row-claude")).toBeInViewport();
    await shot(page, `tab-back-${width}`);
    // The form of a program without a version is opened from the list, and goes back to it.
    await button(page, "codex").click();
    await alone("form");
    await expect(footer).toHaveCount(0);
    await page.getByTestId("ai-cli-form-back").click();
    await whole();
  });
}
