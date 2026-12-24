import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { FLEET, LONG, TAG } from "./fleet";
import { Credentials } from "./server";

/** The host credentials of the settings window, the note under a host's tags and the question before a host is deleted. */
type Lang = "en" | "ko";
type Catalogue = { [key: string]: Catalogue | string };
const CATALOGUES = Object.fromEntries((["en", "ko"] as const).map((lang) => [lang, JSON.parse(readFileSync(new URL(`../../src/lib/i18n/catalogs/app/${lang}.json`, import.meta.url), "utf8")) as Catalogue])) as Record<Lang, Catalogue>;
/** The words at a key below `hostCredentials`, with the plural form for `count`. */
function say(lang: Lang, key: string, values: Record<string, string | number> = {}): string {
  const text = `hostCredentials.${key}`.split(".").reduce<Catalogue | string>((at, part) => (at as Catalogue)[part]!, CATALOGUES[lang]);
  if (typeof text !== "string") throw new Error(`no text: ${key}`);
  return text
    .replace(/\{count, plural, (?:=1 \{([^}]*)\} )?other \{([^}]*)\}\}/g, (_, one: string | undefined, other: string) => ((values.count === 1 && one) || other).replaceAll("#", String(values.count)))
    .replace(/\{(\w+)\}/g, (whole, name: string) => String(values[name] ?? whole));
}
const SECRET = "ghp_never-shown-anywhere-0123456789";

async function open(page: Page, server: Credentials, query = "", lang: Lang = "en"): Promise<void> {
  await server.route(page);
  await page.goto(`/?lang=${lang}${query}`);
}
async function shot(page: Page, name: string): Promise<void> {
  if (!process.env.SHOTS) return;
  await page.waitForTimeout(350);
  await page.screenshot({ path: join(process.env.SHOTS, `${name}.png`) });
}
async function choose(page: Page, trigger: string, name: string): Promise<void> {
  await page.getByTestId(trigger).click();
  await page.getByRole("option", { name, exact: true }).click();
}
const row = (page: Page, name: string): Locator => page.getByTestId(`host-credential-${name}`);
const on = (page: Page, label: string): Locator => page.getByTestId(`host-credential-on-${label}`);

test.describe("the list", () => {
  test("[TC-PDWEB-586] a row says how it is handed over, where it goes and how it stands; unfolded, each host with its reason", async ({ page }) => {
    const server = new Credentials();
    server.credential("gh-bot", { targets: [{ tag: "ci" }, { hostId: FLEET[1]!.id }], hosts: [
      server.host("build-01", { sessions: { old: 2, current: 1 } }),
      server.host("build-02", { state: "failed", code: "CREDENTIAL_WRITE_FAILED", applied: "none" }),
      server.host("away-04", { state: "waiting", applied: "none", changedAt: null }),
      server.host("off-05", { state: "waiting", applied: "none", changedAt: null }),
      server.host("pool-06", { state: "failed", code: "AGENT_UPDATE_REQUIRED", applied: "none" }),
      server.host("pool-07", { state: "a-state-of-later", applied: "none" }),
    ] });
    server.credential("netrc", { kind: "file", target: ".netrc", hosts: [server.host("build-01")] });
    server.credential("own", { kind: "file", target: "", targets: [], hosts: [] });
    server.credential("codex", { kind: "login", target: "codex-api-key", code: "CREDENTIAL_UNREADABLE", hosts: [server.host("build-01")] });
    await open(page, server);
    const place = (name: string): Locator => row(page, name).getByTestId("host-credential-place");
    const summary = (name: string): Locator => row(page, name).getByTestId("host-credential-summary");
    await expect(place("gh-bot")).toContainText(say("en", "kinds.env"));
    await expect(place("gh-bot")).toContainText("GH_TOKEN");
    await expect(place("netrc")).toContainText("~/.netrc");
    await expect(place("own")).toContainText(say("en", "ownFile", { name: "own" }));
    await expect(place("codex")).toContainText(say("en", "logins.codex-api-key"));
    await expect(row(page, "gh-bot").getByTestId("host-credential-targets")).toContainText("Tag ci");
    await expect(row(page, "gh-bot").getByTestId("host-credential-targets")).toContainText("build-02");
    await expect(row(page, "own").getByTestId("host-credential-targets")).toHaveText(say("en", "noTargets"));
    await expect(summary("gh-bot")).toContainText("Failed: 1 of 6");
    await expect(summary("netrc")).toHaveText("Applied on 1 host");
    await expect(summary("own")).toHaveText(say("en", "summary.none"));
    await expect(summary("codex")).toContainText(say("en", "states.reenter"));

    await row(page, "gh-bot").getByRole("button").first().click();
    // The ones somebody has to look at come first, and folded rows hold no hosts.
    expect(await page.locator("[data-standing]").evaluateAll((rows) => rows.map((one) => (one as HTMLElement).dataset.standing))).toEqual(["failed", "agentUpdate", "waiting", "waiting", "unknown", "applied"]);
    await expect(on(page, "build-01")).toContainText(say("en", "states.applied"));
    await expect(on(page, "build-01")).toContainText(say("en", "row.oldSessions", { count: 2 }));
    await expect(on(page, "build-02")).toContainText(say("en", "errors.CREDENTIAL_WRITE_FAILED"));
    await expect(on(page, "away-04")).toContainText(say("en", "row.offline"));
    await expect(on(page, "off-05")).toContainText(say("en", "row.disabled"));
    await expect(on(page, "pool-06")).toContainText(say("en", "states.agentUpdate"));
    await expect(on(page, "pool-07")).toContainText(say("en", "states.unknown"));
    await expect(on(page, "build-01").getByTestId("host-credential-send")).toHaveCount(0);

    await on(page, "build-02").getByTestId("host-credential-send").click();
    await expect(on(page, "build-02")).toHaveAttribute("data-standing", "waiting");
    expect(server.asked.find(({ key }) => key.endsWith("/apply"))?.body).toEqual({ hostId: FLEET[1]!.id });
    await row(page, "gh-bot").getByTestId("host-credential-apply").click();
    await expect.poll(() => server.asked.filter(({ key }) => key.endsWith("/apply")).at(-1)?.body).toEqual({});
  });

  test("[TC-PDWEB-586] nothing stored and not loaded are two different pages, and what was read stays when a later read fails", async ({ page }) => {
    const server = new Credentials();
    server.refuse["GET /host-credentials"] = { status: 500, code: "INTERNAL" };
    await open(page, server);
    await expect(page.getByTestId("host-credentials-failed")).toContainText(say("en", "loadFailed"));
    await expect(page.getByTestId("host-credentials-empty")).toHaveCount(0);
    server.refuse = {};
    await page.getByRole("button", { name: say("en", "retry") }).click();
    await expect(page.getByTestId("host-credentials-empty")).toHaveText(say("en", "empty"));
    await expect(page.getByTestId("host-credentials-failed")).toHaveCount(0);
  });

  test("[TC-PDWEB-586] while something is on its way the list is read again; settled, it is not", async ({ page }) => {
    await page.clock.install();
    const server = new Credentials();
    const [host] = server.credential("gh-bot", { hosts: [server.host("build-01", { state: "waiting", applied: "none" })] }).hosts;
    await open(page, server);
    await expect(row(page, "gh-bot").getByTestId("host-credential-summary")).toContainText(say("en", "states.waiting"));
    Object.assign(host!, { state: "applied", applied: "current" });
    await page.clock.runFor(11_000);
    await expect(row(page, "gh-bot").getByTestId("host-credential-summary")).toHaveText("Applied on 1 host");
    const reads = server.bodies("GET /host-credentials").length;
    await page.clock.runFor(60_000);
    expect(server.bodies("GET /host-credentials").length).toBe(reads);
  });

  test("[TC-PDWEB-586] a change made elsewhere is read though nothing is on its way, once for a burst and only while the list is there", async ({ page }) => {
    await page.clock.install();
    const server = new Credentials();
    const [host] = server.credential("gh-bot", { hosts: [server.host("build-01")] }).hosts;
    await open(page, server);
    const summary = row(page, "gh-bot").getByTestId("host-credential-summary");
    const reads = (): number => server.bodies("GET /host-credentials").length;
    const burst = (): Promise<void> => page.evaluate(() => { for (let i = 0; i < 20; i += 1) window.dispatchEvent(new Event("credentials-changed")); });
    await expect(summary).toHaveText("Applied on 1 host");
    const before = reads();
    Object.assign(host!, { state: "failed", code: "CREDENTIAL_NO_ANSWER" });
    await burst();
    await page.clock.runFor(2_000);
    await expect(summary).toContainText(say("en", "states.failed"));
    await page.clock.runFor(60_000);
    expect(reads()).toBe(before + 1);
    // The form has its own copy, and the list is read when it closes.
    await page.getByTestId("host-credential-add").click();
    await burst();
    await page.clock.runFor(5_000);
    expect(reads()).toBe(before + 1);
    await page.getByTestId("host-credential-back").click();
    await expect.poll(reads).toBe(before + 2);
    // Once the window is closed nothing is read, also of what came just before.
    await burst();
    await page.getByTestId("settings-close").click();
    await expect(page.getByTestId("host-credentials")).toHaveCount(0);
    await burst();
    await page.clock.runFor(5_000);
    expect(reads()).toBe(before + 2);
  });

  test("[TC-PDWEB-586] only a signed-in person who may manage the fleet has the page, and the desktop app has none", async ({ page }) => {
    const server = new Credentials();
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, server);
    await expect(page.getByTestId("settings-tab-hostCredentials")).toBeVisible();
    for (const query of ["&operator", "&desktop"]) {
      await page.goto(`/?lang=en${query}`);
      await expect(page.getByTestId("settings-tab-general")).toBeVisible();
      await expect(page.getByTestId("settings-tab-hostCredentials")).toHaveCount(0);
      await expect(page.getByTestId("host-credentials")).toHaveCount(0);
    }
  });
});

test.describe("adding and changing", () => {
  for (const lang of ["en", "ko"] as const) {
    test(`[TC-PDWEB-587] before it is saved the form says which hosts get the value and who can read it (${lang})`, async ({ page }) => {
      const server = new Credentials();
      await open(page, server, "", lang);
      await page.getByTestId("host-credential-add").click();
      const reach = page.getByTestId("host-credential-reach");
      await expect(reach).toHaveText(say(lang, "form.reachNone"));
      const readers = page.getByTestId("host-credential-readers");
      for (const key of ["form.readersBody", "form.readersOutput", "form.billing"]) await expect(readers).toContainText(say(lang, key));
      await choose(page, "host-credential-target", TAG);
      const names = FLEET.filter(({ tags, desktop }) => tags.includes(TAG) && !desktop).map(({ label }) => label);
      const some = say(lang, "form.reachMore", { hosts: names.slice(0, 5).join(", "), count: names.length - 5 });
      await expect(reach).toContainText(say(lang, "form.reach", { count: names.length, hosts: some }));
      await expect(reach).toContainText(say(lang, "form.reachLater"));
      await page.getByTestId("host-credential-all-names").click();
      await expect(reach).toContainText(names.join(", "));
      // Nothing has been written by looking.
      expect(server.bodies("POST /host-credentials")).toEqual([]);
      await page.locator("#host-credential-name").fill("gh-bot");
      await page.locator("#host-credential-env").fill("GH_TOKEN");
      await expect(page.getByTestId("host-credential-gh-note")).toHaveText(say(lang, "form.ghToken"));
      await page.locator("#host-credential-value").fill(SECRET);
      await page.getByTestId("host-credential-save").click();
      await expect(row(page, "gh-bot")).toBeVisible();
      expect(server.bodies("POST /host-credentials")).toEqual([{ name: "gh-bot", kind: "env", target: "GH_TOKEN", targets: [{ tag: TAG }], value: SECRET }]);
    });
  }

  test("[TC-PDWEB-587] hosts where it clashes, where another is used and where there is no room are named before saving", async ({ page }) => {
    const server = new Credentials();
    server.credential("other", { targets: [{ tag: TAG }] });
    server.credential("direct", { target: "NPM_TOKEN", targets: [{ hostId: FLEET[0]!.id }] });
    await open(page, server);
    await page.getByTestId("host-credential-add").click();
    await page.locator("#host-credential-env").fill("GH_TOKEN");
    await choose(page, "host-credential-target", "ci");
    await expect(page.getByTestId("host-credential-clashing")).toContainText("build-01");
    await page.locator("#host-credential-env").fill("NPM_TOKEN");
    await expect(page.getByTestId("host-credential-reach")).toContainText(say("en", "form.overridden", { hosts: "build-01" }));
    server.full = ["plain-31"];
    await choose(page, "host-credential-target", "plain-31");
    await expect(page.getByTestId("host-credential-full")).toContainText("plain-31");
    await expect(page.getByTestId("host-credential-save")).toBeDisabled();
    server.refuse["POST /host-credentials/preview"] = { status: 500, code: "INTERNAL" };
    await page.getByRole("button", { name: say("en", "form.removeTarget", { target: "plain-31" }) }).click();
    await expect(page.getByTestId("host-credential-reach")).toHaveText(say("en", "form.reachUnknown"));
  });

  test("[TC-PDWEB-587] a shared desktop computer is not offered, and a refusal by the server is said at its field", async ({ page }) => {
    const server = new Credentials();
    server.credential("taken");
    await open(page, server);
    await page.getByTestId("host-credential-add").click();
    await page.getByTestId("host-credential-save").click();
    await expect(page.getByTestId("host-credential-problem-name")).toHaveText(say("en", "errors.CREDENTIAL_NAME_INVALID"));
    await expect(page.getByTestId("host-credential-problem-value")).toHaveText(say("en", "errors.CREDENTIAL_VALUE_REQUIRED"));
    await page.getByTestId("host-credential-target").click();
    await expect(page.getByRole("option", { name: "plain-31" })).toBeVisible();
    await expect(page.getByRole("option", { name: "laptop-32" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.locator("#host-credential-name").fill("taken");
    await page.locator("#host-credential-env").fill("GH_TOKEN");
    await page.locator("#host-credential-value").fill(SECRET);
    await page.getByTestId("host-credential-save").click();
    await expect(page.getByTestId("host-credential-failure")).toHaveText(say("en", "errors.CREDENTIAL_NAME_TAKEN"));
    server.refuse["POST /host-credentials"] = { status: 400, code: "CREDENTIAL_INVALID", details: { problems: [{ field: "target", code: "CREDENTIAL_NAME_REFUSED" }] } };
    await page.getByTestId("host-credential-save").click();
    await expect(page.getByTestId("host-credential-problem-target")).toHaveText(say("en", "errors.CREDENTIAL_NAME_REFUSED"));
  });

  test("[TC-PDWEB-588] the value is masked while it is typed, empty when changed, and nowhere on the page once saved", async ({ page }) => {
    const server = new Credentials();
    await open(page, server);
    await page.getByTestId("host-credential-add").click();
    const value = page.locator("#host-credential-value");
    await expect(value).toHaveAttribute("type", "password");
    await expect(value).toHaveAttribute("autocomplete", "new-password");
    await page.getByTestId("host-credential-kind-file").click();
    // A file has lines: masked by the browser's own style, as a password field is.
    expect(await value.evaluate((field) => getComputedStyle(field).getPropertyValue("-webkit-text-security"))).toBe("disc");
    await value.fill(`machine example.test\npassword ${SECRET}`);
    await page.locator("#host-credential-path").fill("~/.netrc");
    await page.locator("#host-credential-name").fill("netrc");
    await choose(page, "host-credential-target", "plain-31");
    await page.getByTestId("host-credential-save").click();
    await expect(row(page, "netrc")).toBeVisible();
    expect(server.bodies("POST /host-credentials")).toMatchObject([{ value: `machine example.test\npassword ${SECRET}` }]);

    await row(page, "netrc").getByRole("button").first().click();
    await page.getByTestId("host-credential-change").click();
    await expect(value).toHaveValue("");
    await expect(page.locator("#host-credential-value-help")).toHaveText(say("en", "form.valueKept"));
    for (const id of ["host-credential-name", "host-credential-path"]) await expect(page.locator(`#${id}`)).toBeDisabled();
    const kept = await page.evaluate(() => [document.documentElement.outerHTML, ...[...document.querySelectorAll("input, textarea")].map((field) => (field as HTMLInputElement).value), JSON.stringify(localStorage), JSON.stringify(sessionStorage), location.href].join("\n"));
    expect(kept).not.toContain(SECRET);

    // Left empty, no value is sent, so the stored one stays.
    await page.getByTestId("host-credential-save").click();
    await expect(page.getByTestId("host-credentials")).toBeVisible();
    const put = server.asked.find(({ key }) => key.startsWith("PUT "))!.body as object;
    expect(put).toEqual({ targets: [{ hostId: FLEET.find(({ label }) => label === "plain-31")!.id }], replaceExisting: false });
  });

  test("[TC-PDWEB-588] several pasted lines are refused aloud where the field would drop the line breaks", async ({ page }) => {
    await open(page, new Credentials());
    await page.getByTestId("host-credential-add").click();
    const value = page.locator("#host-credential-value");
    const paste = (text: string): Promise<void> => value.evaluate((field, pasted) => {
      const data = new DataTransfer();
      data.setData("text", pasted);
      field.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    }, text);
    await paste("first line\nsecond line");
    await expect(page.getByTestId("host-credential-lines")).toHaveText(say("en", "form.valueLines"));
    await expect(value).toHaveValue("");
    await paste("one line\n");
    await expect(page.getByTestId("host-credential-lines")).toHaveCount(0);
  });

  test("[TC-PDWEB-589] taking a target away says which hosts lose the value, and a new value what open sessions keep", async ({ page }) => {
    const server = new Credentials();
    server.credential("gh-bot", { targets: [{ tag: "ci" }, { hostId: FLEET[30]!.id }], hosts: [server.host("build-01"), server.host("plain-31")] });
    await open(page, server);
    await row(page, "gh-bot").getByRole("button").first().click();
    await page.getByTestId("host-credential-change").click();
    await expect(page.getByTestId("host-credential-withdraws")).toHaveCount(0);
    await page.getByRole("button", { name: say("en", "form.removeTarget", { target: "plain-31" }) }).click();
    await expect(page.getByTestId("host-credential-withdraws")).toHaveText(say("en", "form.withdraws", { count: 1, hosts: "plain-31" }));
    await page.locator("#host-credential-value").fill(SECRET);
    await expect(page.getByTestId("host-credential-replaced")).toHaveText(say("en", "form.valueReplaced"));
  });
});

test.describe("withdrawing", () => {
  for (const lang of ["en", "ko"] as const) {
    test(`[TC-PDWEB-589] the question counts the hosts that lose it now, those that wait and the sessions that keep it (${lang})`, async ({ page }) => {
      const server = new Credentials();
      server.credential("gh-bot", { hosts: [
        server.host("build-01", { sessions: { old: 1, current: 2 } }),
        server.host("build-02"),
        server.host("away-04", { applied: "old", state: "waiting" }),
        // Never sent anything, and away: there is nothing to take from it.
        server.host("off-05", { applied: "none", state: "waiting" }),
      ] });
      await open(page, server, "", lang);
      await row(page, "gh-bot").getByRole("button").first().click();
      await page.getByTestId("host-credential-revoke").click();
      const what = page.getByTestId("host-credential-remove-what");
      await expect(what.getByRole("listitem")).toHaveText([say(lang, "remove.now", { count: 2 }), say(lang, "remove.later", { count: 1 }), say(lang, "remove.sessions", { count: 3 })]);
      await expect(page.getByTestId("host-credential-remove")).toContainText(say(lang, "remove.issuer"));
      expect(server.asked.some(({ key }) => key.startsWith("DELETE"))).toBe(false);
      await shot(page, `revoke-${lang}`);
      await page.getByTestId("host-credential-remove-confirm").click();
      await expect(row(page, "gh-bot")).toHaveCount(0);
      const left = page.getByTestId("host-credentials-left");
      await expect(left).toContainText("gh-bot");
      await expect(left).toContainText(say(lang, "row.offlineWithdraw"));
    });
  }

  test("[TC-PDWEB-589] without a number the sentence about open sessions stays, and only for a variable", async ({ page }) => {
    const server = new Credentials();
    server.credential("env", { hosts: [server.host("build-01")] });
    server.credential("file", { kind: "file", target: ".netrc", hosts: [server.host("build-01")] });
    server.credential("nowhere", { target: "A_TOKEN", hosts: [] });
    await open(page, server);
    const items = async (name: string): Promise<string[]> => {
      await row(page, name).getByRole("button").first().click();
      await row(page, name).getByTestId("host-credential-revoke").click();
      const said = await page.getByTestId("host-credential-remove-what").getByRole("listitem").allTextContents();
      await page.getByRole("button", { name: say("en", "remove.cancel"), exact: true }).click();
      await expect(page.getByTestId("host-credential-remove")).toHaveCount(0);
      return said;
    };
    expect(await items("env")).toEqual([say("en", "remove.now", { count: 1 }), say("en", "remove.sessionsUnknown")]);
    expect(await items("file")).toEqual([say("en", "remove.now", { count: 1 })]);
    expect(await items("nowhere")).toEqual([say("en", "remove.nowhere")]);
  });

  test("[TC-PDWEB-589] deleting a host names what stays on it, and says so again when it did not give it up in time", async ({ page }) => {
    const server = new Credentials();
    server.leftBehind = ["gh-bot", "netrc"];
    await open(page, server, "&part=edit&host=away-04");
    await page.getByTestId("host-form-delete").click();
    await expect(page.getByTestId("host-delete-credentials")).toContainText(say("en", "hostDelete.keeps", { names: "gh-bot, netrc" }));
    await shot(page, "host-delete");
    await page.getByTestId("host-delete-input").fill("away-04");
    await page.getByTestId("host-delete-confirm").click();
    await expect(page.locator("[data-sonner-toast]")).toContainText(say("en", "hostDelete.left", { names: "gh-bot, netrc" }));
  });

  test("[TC-PDWEB-589] deleting several hosts at once names what stays on each", async ({ page }) => {
    const server = new Credentials();
    server.leftBehind = ["gh-bot"];
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, server, "&part=hosts");
    for (const label of ["build-01", "build-02"]) await page.getByTestId(`host-select-${label}`).click();
    await page.getByTestId("bulk-delete").click();
    await expect(page.getByTestId("host-delete-credentials")).toHaveCount(2);
    await shot(page, "host-delete-bulk");
    await page.getByTestId("bulk-delete-confirm-input").fill("2");
    await page.getByTestId("bulk-delete-confirm-confirm").click();
    await expect(page.locator("[data-sonner-toast]").filter({ hasText: say("en", "hostDelete.left", { names: "gh-bot" }) })).toBeVisible();
  });

  test("[TC-PDWEB-589] a host with nothing left gets no note, and an answer that did not come is said", async ({ page }) => {
    const server = new Credentials();
    await open(page, server, "&part=edit&host=away-04");
    await page.getByTestId("host-form-delete").click();
    await expect.poll(() => server.bodies("GET /hosts/:id/credentials").length).toBe(1);
    await expect(page.getByTestId("host-delete-confirm")).toBeVisible();
    await expect(page.getByTestId("host-delete-credentials")).toHaveCount(0);
    server.refuse.left = { status: 500, code: "INTERNAL" };
    await page.goto("/?lang=en&part=edit&host=away-04");
    await page.getByTestId("host-form-delete").click();
    await expect(page.getByTestId("host-delete-credentials-unknown")).toHaveText(say("en", "hostDelete.failed"));
  });

  test("[TC-PDWEB-589] who may not see a host's credentials is told nothing of them", async ({ page }) => {
    const server = new Credentials();
    for (const [status, code] of [[403, "FLEET_ADMIN_REQUIRED"], [404, "HOST_NOT_FOUND"]] as const) {
      server.refuse.left = { status, code };
      const asked = server.bodies("GET /hosts/:id/credentials").length;
      await open(page, server, "&part=edit&host=away-04");
      const answer = page.waitForResponse((response) => response.url().endsWith("/credentials"));
      await page.getByTestId("host-form-delete").click();
      await (await answer).finished();
      await page.waitForTimeout(100);
      expect(server.bodies("GET /hosts/:id/credentials").length).toBe(asked + 1);
      await expect(page.getByTestId("host-delete-confirm")).toBeVisible();
      await expect(page.getByTestId("host-delete-credentials-unknown")).toHaveCount(0);
      await expect(page.getByTestId("host-delete-credentials")).toHaveCount(0);
      await page.unrouteAll();
    }
  });
});

test.describe("a host that has what the server never gave it", () => {
  for (const lang of ["en", "ko"] as const) {
    test(`[TC-PDWEB-586] says why it is sent nothing, first of all, and goes on when a person sends again (${lang})`, async ({ page }) => {
      const server = new Credentials();
      const stopped = { code: "CREDENTIAL_HELD_UNKNOWN" };
      const made = server.credential("gh-bot", { hosts: [server.host("build-02", { state: "failed", code: "CREDENTIAL_WRITE_FAILED" }), server.host("build-01", { state: "failed", applied: "old", ...stopped })] });
      server.list.withdrawing.push({ id: "gone", name: "unknown-1a2b3c4d", kind: null, hosts: [server.host("build-01", { state: "withdrawing", ...stopped })] });
      for (const [width, height] of [[390, 844], [1120, 760]] as const) {
        await page.setViewportSize({ width, height });
        await open(page, server, "", lang);
        await row(page, "gh-bot").getByRole("button").first().click();
        const first = row(page, "gh-bot").getByTestId("host-credential-hosts").getByRole("listitem").first();
        await expect(first).toHaveAttribute("data-standing", "stopped");
        await expect(first).toContainText(say(lang, "states.stopped"));
        await expect(first).toContainText(say(lang, "errors.CREDENTIAL_HELD_UNKNOWN"));
        await shot(page, `stopped-${width}-${lang}`);
        await page.getByTestId("host-credentials-left").scrollIntoViewIfNeeded();
        await shot(page, `stopped-left-${width}-${lang}`);
      }
      const left = page.getByTestId("host-credentials-left");
      await expect(left).toContainText("unknown-1a2b3c4d");
      await left.getByRole("button", { name: say(lang, "row.applyTo", { host: "build-01" }) }).click();
      await expect.poll(() => server.asked.filter(({ key }) => key === "POST /host-credentials/gone/apply").map(({ body }) => body)).toEqual([{ hostId: made.hosts[1]!.hostId }]);
      // On its way now: there is nothing more to press.
      await expect(left.getByRole("button")).toHaveCount(0);
    });
  }

  test("[TC-PDWEB-586] a removal the host did not confirm says what to do there, and can be tried again", async ({ page }) => {
    const server = new Credentials();
    server.list.withdrawing.push({ id: "gone", name: "netrc", kind: "file", hosts: [server.host("build-01", { state: "withdrawing", code: "CREDENTIAL_NO_ANSWER" })] });
    await open(page, server);
    const left = page.getByTestId("host-credentials-left");
    await expect(left).toContainText(say("en", "row.notRemoved"));
    await expect(left.getByRole("button", { name: say("en", "row.removeOn", { host: "build-01" }) })).toHaveText(say("en", "row.removeAgain"));
  });
});

test.describe("what the form says of a place and of a sign-in", () => {
  test("[TC-PDWEB-587] a file without a path is shown where it will be, by the name being typed", async ({ page }) => {
    const server = new Credentials();
    await page.setViewportSize({ width: 1120, height: 760 });
    server.credential("npmrc", { kind: "file", target: "" });
    await open(page, server);
    await expect(row(page, "npmrc").getByTestId("host-credential-place")).toContainText("/pdmux/credentials/npmrc");
    await page.getByTestId("host-credential-add").click();
    await page.getByTestId("host-credential-kind-file").click();
    await page.locator("#host-credential-name").fill("netrc");
    const place = page.getByTestId("host-credential-own-place");
    await expect(place).toContainText("~/.local/state/pdmux/credentials/netrc");
    await expect(place).toContainText("/var/lib/pdmux/credentials/netrc");
    await shot(page, "new-file-1120");
    await page.locator("#host-credential-path").fill("~/.netrc");
    await expect(place).toHaveCount(0);
  });

  test("[TC-PDWEB-589] revoking a sign-in is said to end one that a person made, in the form and before it is done", async ({ page }) => {
    const server = new Credentials();
    server.credential("codex", { kind: "login", target: "codex-api-key", hosts: [server.host("build-01")] });
    server.credential("gh-bot", { hosts: [server.host("build-01")] });
    await open(page, server);
    for (const [name, times] of [["codex", 1], ["gh-bot", 0]] as const) {
      await row(page, name).getByRole("button").first().click();
      await row(page, name).getByTestId("host-credential-revoke").click();
      await expect(page.getByTestId("host-credential-remove-what").getByText(say("en", "remove.logout"))).toHaveCount(times);
      if (times) await shot(page, "revoke-login");
      await page.keyboard.press("Escape");
      await expect(page.getByTestId("host-credential-remove-what")).toHaveCount(0);
    }
    await page.getByTestId("host-credential-add").click();
    await expect(page.getByTestId("host-credential-logout")).toHaveCount(0);
    await page.getByTestId("host-credential-kind-login").click();
    await expect(page.getByTestId("host-credential-logout")).toHaveText(say("en", "form.loginRevoke"));
    await shot(page, "new-login-wide");
  });
});

test.describe("a tag that carries credentials", () => {
  const carrying = (): Credentials => {
    const server = new Credentials();
    server.credential("gh-bot", { targets: [{ tag: TAG }] });
    server.credential("npm-a", { target: "NPM_TOKEN", targets: [{ tag: TAG }] });
    server.credential("npm-b", { target: "NPM_TOKEN", targets: [{ tag: TAG }] });
    server.credential("elsewhere", { target: "X_TOKEN", targets: [{ tag: "other" }] });
    return server;
  };
  for (const [lang, part] of [["en", "edit"], ["ko", "edit"], ["en", "add"]] as const) {
    test(`[TC-PDWEB-590] the note names what the host gets before it is saved (${part}, ${lang})`, async ({ page }) => {
      const server = carrying();
      await open(page, server, `&part=${part}`, lang);
      if (part === "add") await page.getByTestId("host-add-install").click();
      await page.locator("#host-tags").fill("plain");
      await expect(page.getByTestId("host-save")).toBeEnabled();
      await expect(page.getByTestId("tag-grant-note")).toHaveCount(0);
      await page.locator("#host-tags").fill(`plain, ${TAG}`);
      const note = page.getByTestId("tag-grant-note");
      await expect(note).toContainText(say(lang, "tagNote.given", { count: 1, names: "gh-bot" }));
      await expect(note).toContainText(say(lang, "tagNote.who"));
      await expect(note).toContainText(say(lang, "tagNote.clashing", { names: "npm-a, npm-b" }));
      await expect(note).not.toContainText("elsewhere");
      await shot(page, `tag-note-${part}-${lang}`);
    });
  }

  test("[TC-PDWEB-590] a new machine's tags say it as well", async ({ page }) => {
    await open(page, carrying(), "&part=add");
    await page.getByTestId("host-add-vm").click();
    await page.getByTestId("vm-create-tags").fill(TAG);
    await expect(page.getByTestId("tag-grant-note")).toContainText("gh-bot");
    await shot(page, "tag-note-vm");
  });

  test("[TC-PDWEB-590] a host that has the tag already is not asked about, and the save waits for the answer", async ({ page }) => {
    const server = carrying();
    let answer = (): void => undefined;
    const held = new Promise<void>((resolve) => { answer = resolve; });
    await server.route(page);
    await page.route("**/api/host-credentials", async (route) => { await held; await route.fallback(); });
    await page.goto("/?lang=en&part=edit&host=build-02");
    await page.locator("#host-label").fill("renamed");
    await expect(page.getByTestId("host-save")).toBeEnabled();
    expect(server.bodies("GET /host-credentials")).toEqual([]);
    await page.locator("#host-tags").fill(`${TAG}, other`);
    await expect(page.getByTestId("tag-grant-checking")).toBeVisible();
    await expect(page.getByTestId("host-save")).toBeDisabled();
    answer();
    await expect(page.getByTestId("tag-grant-note")).toContainText(say("en", "tagNote.given", { count: 1, names: "elsewhere" }));
    await expect(page.getByTestId("tag-grant-note")).not.toContainText("gh-bot");
    await expect(page.getByTestId("host-save")).toBeEnabled();
  });

  test("[TC-PDWEB-590] who may not see credentials is told why the server refused the tag, at the field; a list that failed is not taken for none", async ({ page }) => {
    const server = carrying();
    server.refuse["GET /host-credentials"] = { status: 403, code: "FLEET_ADMIN_REQUIRED" };
    server.refuse["write host"] = { status: 403, code: "TAG_GRANTS_CREDENTIALS", details: { tags: [TAG] } };
    await open(page, server, "&part=edit");
    await page.locator("#host-tags").fill(TAG);
    await expect(page.getByTestId("host-save")).toBeEnabled();
    await expect(page.getByTestId("tag-grant-unknown")).toHaveCount(0);
    await page.getByTestId("host-save").click();
    await expect(page.getByTestId("tag-grant-refused")).toHaveText(say("en", "tagRefused", { tags: TAG }));
    await expect(page.locator("#host-tags")).toHaveAttribute("aria-invalid", "true");
    await shot(page, "tag-refused");
    await page.locator("#host-tags").fill("plain");
    await expect(page.getByTestId("tag-grant-refused")).toHaveCount(0);

    server.refuse = { "GET /host-credentials": { status: 500, code: "INTERNAL" } };
    await page.goto("/?lang=en&part=edit");
    await page.locator("#host-tags").fill(TAG);
    await expect(page.getByTestId("tag-grant-unknown")).toHaveText(say("en", "tagNote.failed"));
    await expect(page.getByTestId("host-save")).toBeEnabled();
  });
});

test.describe("signing in with a device code", () => {
  const start = async (page: Page, server: Credentials, lang: Lang = "en"): Promise<Locator> => {
    await page.clock.install({ time: new Date("2026-12-18T02:10:10Z") });
    await open(page, server, "", lang);
    await page.getByTestId("host-credential-sign-in").click();
    await expect(page.getByTestId("device-sign-in-start")).toBeDisabled();
    await choose(page, "device-sign-in-host", "build-01");
    await page.getByTestId("device-sign-in-start").click();
    return page.getByTestId("device-sign-in");
  };
  /** The page's timer starts only once the answer before it is there, so the clock goes on until the page shows it. */
  const later = (page: Page, shown: () => Promise<void>): Promise<void> => expect(async () => {
    await page.clock.runFor(2100);
    await shown();
  }).toPass({ timeout: 10_000 });
  const phase = (view: Locator, name: string) => (): Promise<void> => expect(view).toHaveAttribute("data-phase", name, { timeout: 300 });
  const waiting = { state: "waiting" as const, userCode: "ABCD-12345", url: "https://auth.example.test/device", expiresAt: "2026-12-18T02:25:00Z" };

  for (const lang of ["en", "ko"] as const) {
    test(`[TC-PDWEB-591] it goes from getting a code over waiting to signed in (${lang})`, async ({ page }) => {
      const server = new Credentials();
      const view = await start(page, server, lang);
      await expect(page.getByTestId("device-sign-in-preparing")).toHaveText(say(lang, "signIn.preparing"));
      Object.assign(server.signIn!, waiting);
      await later(page, phase(view, "waiting"));
      await expect(page.getByTestId("device-sign-in-code")).toHaveText("ABCD-12345");
      await expect(page.getByTestId("device-sign-in-link")).toHaveAttribute("href", waiting.url);
      await expect(page.getByTestId("device-sign-in-link")).toHaveAttribute("rel", /noopener/);
      await expect(page.getByTestId("device-sign-in-left")).toContainText(say(lang, "signIn.minutes", { count: 14 }));
      await expect(view).toContainText(say(lang, "signIn.own"));
      await shot(page, `device-${lang}`);
      Object.assign(server.signIn!, { state: "signed-in", userCode: null, url: null });
      await later(page, phase(view, "signed-in"));
      await expect(page.getByTestId("device-sign-in-done")).toBeVisible();
      await expect(page.getByTestId("device-sign-in-code")).toHaveCount(0);
      await page.getByTestId("device-sign-in-close").click();
      await expect(page.getByTestId("host-credentials")).toBeVisible();
      // Over: there is nothing to stop.
      expect(server.asked.some(({ key }) => key.startsWith("DELETE"))).toBe(false);
    });
  }

  test("[TC-PDWEB-591] the CLI is chosen, and the one chosen is asked for", async ({ page }) => {
    const server = new Credentials();
    await open(page, server);
    await page.getByTestId("host-credential-sign-in").click();
    await choose(page, "device-sign-in-host", "build-01");
    await expect(page.getByTestId("device-sign-in-program-codex")).toHaveAttribute("data-state", "on");
    await page.getByTestId("device-sign-in-program-gh").click();
    await shot(page, "device-choose");
    await page.getByTestId("device-sign-in-start").click();
    await expect(page.getByTestId("device-sign-in")).toContainText(say("en", "signIn.heading", { program: "gh", host: "build-01" }));
    expect(server.bodies("POST /hosts/:id/sign-ins")).toEqual([{ program: "gh" }]);
  });

  test("[TC-PDWEB-591] an expired code and a failure say so and can be started again", async ({ page }) => {
    const server = new Credentials();
    const view = await start(page, server);
    Object.assign(server.signIn!, { ...waiting, state: "expired" });
    await later(page, phase(view, "expired"));
    await expect(page.getByTestId("device-sign-in-expired")).toHaveText(say("en", "signIn.expired"));
    await page.getByTestId("device-sign-in-again").click();
    await expect(view).toHaveAttribute("data-phase", "preparing");
    Object.assign(server.signIn!, { state: "failed", code: "COMMAND_NOT_FOUND" });
    await later(page, phase(view, "failed"));
    await expect(page.getByTestId("device-sign-in-failed")).toHaveText(say("en", "errors.COMMAND_NOT_FOUND"));
    server.refuse["POST sign-in"] = { status: 409, code: "HOST_OFFLINE" };
    await page.getByTestId("device-sign-in-again").click();
    await expect(page.getByTestId("device-sign-in-failed")).toHaveText(say("en", "errors.HOST_OFFLINE"));
  });

  test("[TC-PDWEB-591] a read that failed is said and tried again; leaving stops the sign-in on the host", async ({ page }) => {
    const server = new Credentials();
    const view = await start(page, server);
    Object.assign(server.signIn!, waiting);
    await later(page, phase(view, "waiting"));
    server.refuse["GET sign-in"] = { status: 502, code: "INTERNAL" };
    const unreachable = page.getByTestId("device-sign-in-unreachable");
    await later(page, () => expect(unreachable).toBeVisible({ timeout: 300 }));
    await expect(page.getByTestId("device-sign-in-code")).toHaveText("ABCD-12345");
    server.refuse = {};
    await later(page, () => expect(unreachable).toHaveCount(0, { timeout: 300 }));
    await expect(view).toHaveAttribute("data-phase", "waiting");
    await page.getByTestId("device-sign-in-stop").click();
    await expect(page.getByTestId("host-credentials")).toBeVisible();
    await expect.poll(() => server.bodies("DELETE /hosts/:id/sign-ins/s1").length).toBe(1);
  });

  for (const [width, height, lang] of [[390, 844, "en"], [390, 844, "ko"], [1440, 900, "en"], [1440, 900, "ko"]] as const) {
    test(`[TC-PDMCP-408] a person whose own API key is signing the host in is told which key, and stops it or leaves it (${width}, ${lang})`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const server = new Credentials();
      const name = "nightly-deployment-and-release-coordination-key-of-the-platform-t";
      server.refuse["POST sign-in"] = { status: 409, code: "SIGN_IN_BUSY", details: { signInId: "k9", apiKey: { id: "key-1", name } } };
      const view = await start(page, server, lang);
      await expect(page.getByTestId("device-sign-in-of-key")).toHaveText(say(lang, "signIn.ofKey", { key: name }));
      expect(await view.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
      await shot(page, `device-of-key-${width}-${lang}`);
      expect(server.asked.some(({ key }) => key.startsWith("DELETE"))).toBe(false);
      // The key's ended by itself meanwhile: the person's starts all the same.
      if (lang === "ko") server.refuse["DELETE sign-in"] = { status: 404, code: "SIGN_IN_NOT_FOUND" };
      delete server.refuse["POST sign-in"];
      await page.getByTestId("device-sign-in-take-over").click();
      await expect(view).toHaveAttribute("data-phase", "preparing");
      expect(server.asked.map(({ key }) => key).filter((key) => key.includes("/sign-ins")).slice(0, 3)).toEqual(["POST /hosts/:id/sign-ins", "DELETE /hosts/:id/sign-ins/k9", "POST /hosts/:id/sign-ins"]);
    });
  }

  test("[TC-PDWEB-591] an address that is not plain https is no link", async ({ page }) => {
    const server = new Credentials();
    const view = await start(page, server);
    Object.assign(server.signIn!, { ...waiting, url: "javascript:alert(1)" });
    await later(page, phase(view, "waiting"));
    await expect(page.getByTestId("device-sign-in-no-link")).toHaveText(say("en", "signIn.noLink"));
    await expect(page.getByTestId("device-sign-in-link")).toHaveCount(0);
  });
});

test.describe("on every screen", () => {
  const SIZES = [[390, 844], [320, 568], [768, 1024], [1120, 760], [1440, 900]] as const;
  /** Elements whose text is wider than their box, or that reach out of the window's content. */
  const overflow = (page: Page): Promise<string[]> => page.evaluate(() => {
    const content = document.querySelector("[data-testid='host-credentials'], [data-pdmux-inline-editor]")!;
    const edge = content.getBoundingClientRect();
    return [content, ...content.querySelectorAll<HTMLElement>("*")].flatMap((one) => {
      const box = one.getBoundingClientRect();
      if (box.width <= 1 || box.height <= 1 || one.closest("svg") || one.closest(".sr-only")) return [];
      const style = getComputedStyle(one);
      const cut = one.scrollWidth > one.clientWidth + 1 && style.display !== "inline" && style.overflowX !== "visible" && style.textOverflow !== "ellipsis" && !(one instanceof HTMLInputElement);
      const out = box.right > edge.right + 1 || box.left < edge.left - 1 || box.right > innerWidth + 1;
      return cut || out ? [`${one.tagName}.${one.getAttribute("data-testid") ?? one.className.toString().slice(0, 60)} ${Math.round(box.left)}-${Math.round(box.right)}/${Math.round(edge.right)}`] : [];
    });
  });
  const filled = (): Credentials => {
    const server = new Credentials();
    server.credential("gh-bot", { hosts: server.everywhere({ "build-02": { state: "failed", code: "CREDENTIAL_WRITE_FAILED", applied: "none" }, "away-04": { state: "waiting", applied: "none" }, "off-05": { state: "waiting", applied: "old", sessions: { old: 3, current: 0 } }, [LONG]: { state: "failed", code: "CREDENTIAL_CONFLICT", applied: "none" } }) });
    server.credential("a-credential-with-the-longest-name-there-can-be-x", { kind: "file", target: `.config/${"deep-folder/".repeat(12)}credentials.json`, targets: [{ hostId: FLEET[2]!.id }, { tag: "ci" }], hosts: [server.host(LONG)] });
    server.credential("codex", { kind: "login", target: "codex-api-key", targets: [{ tag: "ci" }], hosts: [server.host("build-01")] });
    server.list.withdrawing.push({ id: "gone", name: "old-token", kind: "env", hosts: [server.host("away-04", { state: "withdrawing" })] });
    server.list.withdrawing.push({ id: "unknown", name: "unknown-1a2b3c4d", kind: null, hosts: [server.host("build-01", { state: "withdrawing", code: "CREDENTIAL_HELD_UNKNOWN" })] });
    return server;
  };
  for (const [width, height] of SIZES) {
    for (const lang of ["en", "ko"] as const) {
      for (const theme of ["light", "dark"] as const) {
        test(`[TC-PDWEB-592] long names and thirty hosts stay inside at ${width}×${height} (${lang}, ${theme})`, async ({ page }) => {
          await page.setViewportSize({ width, height });
          const server = filled();
          await open(page, server, theme === "dark" ? "&dark" : "", lang);
          const name = `${width}x${height}-${lang}-${theme}`;
          await expect(row(page, "gh-bot")).toBeVisible();
          expect(await overflow(page)).toEqual([]);
          await shot(page, `list-${name}`);
          await row(page, "gh-bot").getByRole("button").first().click();
          await expect(on(page, "pool-30")).toBeVisible();
          expect(await overflow(page)).toEqual([]);
          await shot(page, `hosts-${name}`);
          await row(page, "gh-bot").getByTestId("host-credential-change").click();
          await expect(page.getByTestId("host-credential-reach")).toContainText("build-01");
          expect(await overflow(page)).toEqual([]);
          await shot(page, `form-${name}`);
          await page.getByTestId("host-credential-all-names").click();
          await page.getByTestId("host-credential-readers").scrollIntoViewIfNeeded();
          expect(await overflow(page)).toEqual([]);
          await shot(page, `form-end-${name}`);
          await page.getByTestId("host-credential-back").click();
          await page.getByTestId("host-credential-sign-in").click();
          await choose(page, "device-sign-in-host", LONG);
          await page.getByTestId("device-sign-in-start").click();
          await expect(page.getByTestId("device-sign-in")).toHaveAttribute("data-phase", "preparing");
          Object.assign(server.signIn!, { state: "waiting", userCode: "ABCD-12345", url: "https://auth.example.test/device", expiresAt: new Date(Date.now() + 600_000).toISOString() });
          await expect(page.getByTestId("device-sign-in-code")).toBeVisible();
          expect(await overflow(page)).toEqual([]);
          const code = page.getByTestId("device-sign-in-code");
          expect(await code.evaluate((one) => one.scrollWidth <= one.clientWidth)).toBe(true);
          await shot(page, `device-${name}`);
        });
      }
    }
  }

  test("[TC-PDWEB-592] what is pressed on a phone is 44px high", async ({ browser }) => {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, baseURL: "http://127.0.0.1:5246" });
    const page = await context.newPage();
    await open(page, filled());
    await row(page, "gh-bot").getByRole("button").first().click();
    const small = (): Promise<string[]> => page.evaluate(() => [...document.querySelectorAll<HTMLElement>("[data-testid='host-credentials'] button, [data-pdmux-inline-editor] :is(button, input:not([type=hidden]))")].flatMap((one) => {
      const box = one.getBoundingClientRect();
      // The hint's and the checkbox's target is wider than what is drawn.
      const after = getComputedStyle(one, "::after");
      const reach = Math.max(box.height, after.content === "none" ? 0 : Number.parseFloat(after.height) || 0);
      return box.width > 1 && reach < 43.5 && one.getAttribute("role") !== "checkbox" ? [`${one.getAttribute("data-testid") ?? one.id ?? one.textContent} ${box.height}`] : [];
    }));
    expect(await small()).toEqual([]);
    await row(page, "gh-bot").getByTestId("host-credential-change").click();
    await expect(page.getByTestId("host-credential-form")).toBeVisible();
    expect(await small()).toEqual([]);
    await context.close();
  });

  test("[TC-PDWEB-592] pictures of the empty list, the failure and an unfilled form", async ({ page }) => {
    for (const lang of ["en", "ko"] as const) {
      const server = new Credentials();
      await page.setViewportSize({ width: 390, height: 844 });
      await open(page, server, "", lang);
      await expect(page.getByTestId("host-credentials-empty")).toBeVisible();
      expect(await overflow(page)).toEqual([]);
      await shot(page, `empty-${lang}`);
      for (const kind of ["env", "file", "login"]) {
        if (kind === "env") await page.getByTestId("host-credential-add").click();
        await page.getByTestId(`host-credential-kind-${kind}`).click();
        expect(await overflow(page)).toEqual([]);
        await shot(page, `new-${kind}-${lang}`);
      }
      server.refuse["GET /host-credentials"] = { status: 500, code: "INTERNAL" };
      await page.goto(`/?lang=${lang}`);
      await expect(page.getByTestId("host-credentials-failed")).toBeVisible();
      await shot(page, `failed-${lang}`);
      await page.unrouteAll();
    }
  });
});
