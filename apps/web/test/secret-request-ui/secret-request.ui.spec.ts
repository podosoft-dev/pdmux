import { expect, test, type Page, type Request } from "@playwright/test";
import type { SecretRequestView } from "@pdmux/core";
import { DIGEST, ended, ID, LONG_ADDRESS, LONG_HOST, refusal, stored, unofficial, view } from "./answers";

const VALUE = "ghp_MARKED0000secret1111value2222";
type Answer = SecretRequestView | { status: number; body: string } | "down";
interface Given {
  views: Answer[];
  post?: { status: number; body: string } | "down";
}
/** Answers the two routes; the last view of the list is the answer from then on. */
async function open(page: Page, given: Given, query = ""): Promise<{ posts: Request[]; said: string[] }> {
  // The moment the request was made: a test that moves time has installed its own clock first.
  if (!moving.has(page)) await page.clock.setFixedTime("2026-12-25T10:00:00.000Z");
  const posts: Request[] = [];
  const said: string[] = [];
  page.on("console", (message) => said.push(message.text()));
  page.on("pageerror", (error) => said.push(error.message));
  const views = [...given.views];
  await page.route(`**/api/secret-requests/${ID}`, async (route) => {
    const next = views.length > 1 ? views.shift()! : views[0]!;
    if (next === "down") return route.abort();
    if ("status" in next) return route.fulfill({ status: next.status, contentType: "application/json", body: next.body });
    return route.fulfill({ json: next });
  });
  await page.route(`**/api/secret-requests/${ID}/value`, async (route) => {
    posts.push(route.request());
    const answer = given.post ?? { status: 200, body: JSON.stringify(stored()) };
    if (answer === "down") return route.abort();
    return route.fulfill({ status: answer.status, contentType: "application/json", body: answer.body });
  });
  await page.goto(`/${query}`);
  await expect(page.getByTestId("secret-request")).toBeVisible();
  return { posts, said };
}

const moving = new WeakSet<Page>();
const field = (page: Page) => page.getByTestId("secret-input");
const save = (page: Page) => page.getByTestId("secret-save");
const state = (page: Page) => page.getByTestId("secret-state");
const failure = (page: Page) => page.getByTestId("secret-failure");

/** The value is nowhere a person or a script would find it afterwards. */
async function nowhere(page: Page, said: string[]): Promise<void> {
  const kept = await page.evaluate(() => [location.href, JSON.stringify(localStorage), JSON.stringify(sessionStorage), document.cookie, document.body.innerHTML, ...[...document.querySelectorAll("input")].map((one) => one.value)]);
  for (const text of [...kept, ...said]) expect(text).not.toContain(VALUE);
}

const host = (page: Page) => page.getByTestId("secret-host");

test("[TC-PDMCP-543] the host is the largest text, with the item, the key, the end and what is replaced", async ({ page }) => {
  await open(page, { views: [view({ replaces: true })] });
  await expect(host(page)).toHaveText("api.github.com");
  await expect(page.getByTestId("secret-address")).toHaveText("https://api.github.com");
  const sizes = await page.evaluate(() => {
    const own = [...document.querySelectorAll<HTMLElement>("body *")].filter((one) => [...one.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim()));
    const size = (one: Element): number => parseFloat(getComputedStyle(one).fontSize);
    const large = document.querySelector("[data-testid=secret-host]")!;
    const full = document.querySelector("[data-testid=secret-address]")!;
    return { host: size(large), weight: getComputedStyle(large).fontWeight, full: size(full), others: Math.max(...own.filter((one) => !large.contains(one)).map(size)) };
  });
  expect(sizes).toMatchObject({ host: 20, weight: "600", full: 13 });
  expect(sizes.host).toBeGreaterThan(sizes.others);
  await expect(page.getByTestId("auth-brand")).toContainText("pdmux");
  await expect(state(page)).toHaveText("Enter the value within 15 minutes (until 10:15 AM).");
  const facts = page.getByTestId("secret-facts");
  for (const text of ["github-build", "release-bot", "This one replaces it"]) await expect(facts).toContainText(text);
  await expect(page.getByTestId("secret-fact-internal")).toHaveCount(0);
  await expect(page.getByTestId("secret-fact-header")).toBeHidden();
  await page.getByTestId("secret-details").click();
  for (const [id, text] of [["header", "Authorization"], ["methods", "GET, POST"], ["asked", "10:00 AM"], ["organization", "Platform"]]) await expect(page.getByTestId(`secret-fact-${id}`)).toHaveText(text!);
  await expect(page.locator("button[data-slot=button].bg-primary")).toHaveCount(1);
});

test("[TC-PDMCP-543] names others wrote are drawn as text, and a long address wraps without being cut", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const name = '<img src=x onerror="window.ran=1"> connection';
  await open(page, { views: [view({ address: LONG_ADDRESS, target: { type: "http-connection", id: "c1", name }, requestedBy: { keyName: "<b>bold</b>" } })] });
  await expect(page.getByTestId("secret-fact-target")).toHaveText(name);
  await expect(page.getByTestId("secret-fact-key")).toHaveText("<b>bold</b>");
  expect(await page.evaluate(() => (window as unknown as { ran?: number }).ran)).toBeUndefined();
  const address = page.getByTestId("secret-address");
  await expect(address).toHaveText(LONG_ADDRESS);
  await expect(host(page)).toHaveText("jira-gateway.build.internal.example.com:8443");
  for (const one of [address, host(page)]) {
    const fits = await one.evaluate((element) => ({ wide: element.scrollWidth <= element.clientWidth, high: element.scrollHeight <= element.clientHeight + 1, page: document.documentElement.scrollWidth <= innerWidth }));
    expect(fits).toEqual({ wide: true, high: true, page: true });
  }
});

test("[TC-PDMCP-543] a host with a look-alike letter is shown in its xn-- form, large and in full", async ({ page }) => {
  // The first letter of the host is the Cyrillic one that looks like a Latin "a".
  await open(page, { views: [unofficial({ address: "https://\u0430pi.github.com/repos" })] });
  const written = new URL("https://\u0430pi.github.com").host;
  expect(written.startsWith("xn--")).toBe(true);
  await expect(host(page)).toHaveText(written);
  await expect(page.getByTestId("secret-address")).toHaveText(`https://${written}/repos`);
  expect(await page.locator("body").innerText()).not.toContain("\u0430");
});

test("[TC-PDMCP-543] the end of a long host stays on one line on the narrowest phone", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await open(page, { views: [unofficial({ address: LONG_HOST })] });
  await expect(host(page)).toHaveText(new URL(LONG_HOST).host);
  const end = host(page).locator("[data-piece]").last();
  await expect(end).toHaveText("example.net");
  expect(await end.evaluate((one) => one.getBoundingClientRect().height / parseFloat(getComputedStyle(one).lineHeight))).toBeLessThan(1.5);
  expect(await host(page).evaluate((one) => one.scrollWidth <= one.clientWidth && document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("[TC-PDMCP-543] an end too long for the line breaks after a dot, not inside its port", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await open(page, { views: [view({ address: "http://tracker.build.internal:8080/api", addressCheck: "unknown" })] });
  const port = host(page).getByText("internal:8080", { exact: true });
  expect(await port.evaluate((one) => one.getBoundingClientRect().height / parseFloat(getComputedStyle(one).lineHeight))).toBeLessThan(1.5);
});

test("[TC-PDMCP-545] the field is reached without scrolling on a phone, whatever the address", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, timezoneId: "UTC" });
  for (const lang of ["en", "ko"]) {
    for (const address of [LONG_ADDRESS, LONG_HOST]) {
      const page = await context.newPage();
      const detail = view().detail;
      await open(page, { views: [unofficial({ address, replaces: true, detail: { ...detail, connection: { ...detail.connection!, internal: true } } })] }, `?lang=${lang}`);
      const box = (await field(page).boundingBox())!;
      const bottom = Math.round(box.y + box.height);
      console.log(`field bottom at 390x844, ${lang}, ${new URL(address).host.length} letters of host: ${bottom}`);
      expect(bottom).toBeLessThanOrEqual(844);
      await page.close();
    }
  }
  await context.close();
});

test("[TC-PDMCP-544] an address that is not official is said to be so and cannot be saved unconfirmed", async ({ page }) => {
  const { posts, said } = await open(page, { views: [unofficial()] });
  await expect(page.getByTestId("secret-unofficial")).toContainText("Not the official GitHub address");
  await field(page).fill(VALUE);
  await expect(save(page)).toBeDisabled();
  await field(page).press("Enter");
  expect(posts).toHaveLength(0);
  await page.getByTestId("secret-confirm").click();
  await save(page).click();
  await expect(state(page)).toContainText("was saved");
  expect(posts.map((one) => one.postDataJSON())).toEqual([{ values: { value: VALUE }, digest: DIGEST, addressConfirmed: true }]);
  await nowhere(page, said);
});

test("[TC-PDMCP-544] a Jira address is named as Jira, and an address nobody can judge has no box", async ({ page }) => {
  const detail = { kind: "http-connection-header" as const, header: "Authorization", format: "raw" as const, connection: { kind: "jira" as const, deployment: "cloud" as const, methods: ["GET"], internal: true } };
  await open(page, { views: [unofficial({ detail })] });
  await expect(page.getByTestId("secret-unofficial")).toContainText("Not the official Jira address");
  await expect(page.getByTestId("secret-fact-internal")).toContainText("Yes");
  await page.unrouteAll();
  await open(page, { views: [view({ addressCheck: "unknown" })] });
  await expect(page.getByTestId("secret-confirm")).toHaveCount(0);
  await expect(page.getByTestId("secret-unofficial")).toHaveCount(0);
});

for (const kind of ["github", "http"] as const) {
  test(`[TC-PDMCP-559] of an address of no known service, kind ${kind}, the page says that it cannot tell whose it is, and names the header`, async ({ page }) => {
    const detail = { ...view().detail, header: "X-Api-Key", connection: { kind, deployment: null, methods: ["GET"], internal: false } } as SecretRequestView["detail"];
    await open(page, { views: [view({ address: "https://tracker.example.net", addressCheck: "unknown", detail })] });
    await expect(page.getByTestId("secret-whose")).toHaveText("PDMux cannot tell whose server this is, so check that you know the address.");
    await expect(page.getByTestId("secret-facts").getByTestId("secret-fact-header")).toHaveText("X-Api-Key");
    await expect(page.getByTestId("secret-fact-header")).toBeVisible();
    await page.unrouteAll();
    // Of a service's own address there is nothing to say, and Authorization is the header everybody expects.
    await open(page, { views: [view()] });
    await expect(page.getByTestId("secret-whose")).toHaveCount(0);
    await expect(page.getByTestId("secret-facts").getByTestId("secret-fact-header")).toHaveCount(0);
  });
}

const OTHER = "9f8e7d6c";
for (const [what, before, after, words] of [
  ["a header's address", unofficial(), unofficial({ digest: OTHER, replaces: true }), "nothing was saved"],
] as const) {
  test(`[TC-PDMCP-560] when ${what} changed meanwhile, the request is shown again, with an emptied field`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const { posts, said } = await open(page, { views: [before, after], post: refusal(409, "SECRET_REQUEST_CHANGED") });
    const confirm = page.getByTestId("secret-confirm");
    if (await confirm.count()) await confirm.click();
    if (await field(page).count()) await field(page).fill(VALUE);
    await save(page).click();
    await expect(page.getByTestId("secret-changed")).toContainText(words);
    await expect(page.getByTestId("secret-changed")).toBeInViewport({ ratio: 1 });
    // All of it is in the open, as it is now, and what was confirmed or typed before counts for nothing.
    await expect(page.getByTestId("secret-details-body")).toBeVisible();
    await expect(field(page)).toHaveValue("");
    await expect(save(page)).toBeDisabled();
    if (await confirm.count()) await expect(confirm).not.toBeChecked();
    await expect(failure(page)).toHaveCount(0);
    await nowhere(page, said);

    // The next value is sent for what is shown now.
    if (await confirm.count()) await confirm.click();
    if (await field(page).count()) await field(page).fill(VALUE);
    await save(page).click();
    await expect.poll(() => posts.map((one) => (one.postDataJSON() as { digest: string }).digest)).toEqual([DIGEST, OTHER]);
  });
}

test("[TC-PDMCP-560] a change found while the request is read again for another reason is said too", async ({ page }) => {
  await open(page, { views: [view(), view({ digest: OTHER, replaces: true })], post: "down" });
  await field(page).fill(VALUE);
  await save(page).click();
  await expect(page.getByTestId("secret-changed")).toBeVisible();
  await expect(failure(page)).toHaveCount(0);
  await expect(field(page)).toHaveValue("");
});

test("[TC-PDMCP-545] the value is masked, sent once and emptied, and the request then says it is stored", async ({ page }) => {
  const { posts, said } = await open(page, { views: [view()], post: { status: 200, body: JSON.stringify(stored(true)) } });
  await expect(field(page)).toHaveAttribute("type", "password");
  await expect(field(page)).toHaveAttribute("autocomplete", "off");
  await expect(field(page)).not.toHaveAttribute("name");
  await expect(save(page)).toBeDisabled();
  await field(page).fill(VALUE);
  await field(page).press("Enter");
  await expect(state(page)).toContainText("the old one is gone");
  await expect(page.getByTestId("secret-form")).toHaveCount(0);
  expect(posts).toHaveLength(1);
  expect(posts[0]!.url()).not.toContain(VALUE);
  expect(posts[0]!.postDataJSON()).toEqual({ values: { value: VALUE }, digest: DIGEST });
  await nowhere(page, said);
});

const REFUSED = [
  ["a line break", refusal(400, "SECRET_VALUE_INVALID", { field: "value", problem: "line-break" }), "line break"],
  ["characters", refusal(400, "SECRET_VALUE_INVALID", { field: "value", problem: "characters" }), "cannot carry"],
  ["too long", refusal(400, "SECRET_VALUE_INVALID", { field: "value", problem: "too-long" }), "too long"],
  ["empty", refusal(400, "SECRET_VALUE_INVALID", { field: "value", problem: "empty" }), "Enter a value"],
  ["the header limit", refusal(400, "CONNECTION_INVALID"), "most headers"],
  ["too many tries", refusal(429, "RATE_LIMITED"), "Wait a minute"],
  ["a body not taken", refusal(400, "VALIDATION_ERROR"), "could not be saved"],
] as const;
for (const [what, answer, words] of REFUSED) {
  test(`[TC-PDMCP-545] after a refusal for ${what} the field is empty and takes it again`, async ({ page }) => {
    const { said } = await open(page, { views: [view()], post: answer });
    await field(page).fill(VALUE);
    await save(page).click();
    await expect(failure(page)).toContainText(words);
    await expect(field(page)).toHaveValue("");
    await expect(field(page)).toBeEnabled();
    await nowhere(page, said);
  });
}

test("[TC-PDMCP-545] when nothing answers the value is emptied and the person is told what is known", async ({ page }) => {
  const { said } = await open(page, { views: [view(), "down"], post: "down" });
  await field(page).fill(VALUE);
  await save(page).click();
  await expect(failure(page)).toContainText("not known whether the value was saved");
  await expect(field(page)).toHaveValue("");
  await nowhere(page, said);
});

test("[TC-PDMCP-545] a lost answer is settled by reading the request again", async ({ page }) => {
  await open(page, { views: [view()], post: "down" });
  await field(page).fill(VALUE);
  await save(page).click();
  await expect(failure(page)).toHaveText("The value was not saved. Enter it again.");
  await page.unrouteAll();
  await open(page, { views: [view(), ended("stored")], post: "down" });
  await field(page).fill(VALUE);
  await save(page).click();
  await expect(state(page)).toContainText("was saved");
  await expect(failure(page)).toHaveCount(0);
});

const ENDS = [
  ["stored", "was saved"],
  ["expired", "ran out"],
  ["replaced", "newer request"],
  ["address-changed", "address changed"],
  ["target-gone", "has been deleted"],
  ["key-unusable", "can no longer be used"],
] as const;
for (const [end, words] of ENDS) {
  test(`[TC-PDMCP-545] a request that is ${end} says so and takes no value`, async ({ page }) => {
    await open(page, { views: [ended(end)] });
    await expect(state(page)).toContainText(words);
    await expect(page.getByTestId("secret-form")).toHaveCount(0);
    await expect(page.getByTestId("secret-address")).toHaveText("https://api.github.com");
  });
  if (end === "stored") continue;
  test(`[TC-PDMCP-545] a request found ${end} at saving time says so`, async ({ page }) => {
    await open(page, { views: [view()], post: refusal(409, "SECRET_REQUEST_CLOSED", { state: end }) });
    await field(page).fill(VALUE);
    await save(page).click();
    await expect(state(page)).toContainText(words);
    await expect(page.getByTestId("secret-form")).toHaveCount(0);
  });
}

const PROBLEMS = [
  ["another account's or unknown", refusal(404, "SECRET_REQUEST_NOT_FOUND"), "no such request for your account"],
  ["not the person's own session", refusal(403, "SECRET_REQUEST_PERSON_REQUIRED"), "Only the person whose key asked"],
  ["no administrator's any more", refusal(403, "FLEET_ADMIN_REQUIRED"), "can no longer change the hosts"],
  ["read too often", refusal(429, "RATE_LIMITED"), "Wait a minute"],
  ["on a server without them", refusal(404, "SECRET_REQUESTS_UNAVAILABLE"), "has no secret requests"],
  ["read while signed out", refusal(401, "AUTH_REQUIRED"), "signed out"],
] as const;
for (const [what, answer, words] of PROBLEMS) {
  test(`[TC-PDMCP-545] a request that is ${what} shows one sentence and nothing of it`, async ({ page }) => {
    await open(page, { views: [answer] });
    await expect(page.getByTestId("secret-problem")).toContainText(words);
    await expect(page.getByTestId("secret-destination")).toHaveCount(0);
    await expect(field(page)).toHaveCount(0);
  });
}

test("[TC-PDMCP-545] a server that cannot be reached offers another try", async ({ page }) => {
  await open(page, { views: ["down", view()] });
  await expect(page.getByTestId("secret-problem")).toContainText("did not answer");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(field(page)).toBeVisible();
});

test("[TC-PDMCP-545] a request that runs out while the page is open says so", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-12-25T10:14:00.000Z") });
  moving.add(page);
  await open(page, { views: [view({ expiresAt: "2026-12-25T10:15:00.000Z" }), ended("expired")] });
  await field(page).fill(VALUE);
  await page.clock.runFor(62_000);
  await expect(state(page)).toContainText("ran out");
  await expect(field(page)).toHaveCount(0);
});

test("[TC-PDMCP-545] on a touch phone what is pressed is 44px high", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  await open(page, { views: [unofficial()] });
  for (const target of [field(page), save(page), page.locator("label", { has: page.getByTestId("secret-confirm") })]) {
    expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  }
  await context.close();
});

test("[TC-PDMCP-551] an address that is a secret itself is not shown, and the page says why", async ({ page }) => {
  await open(page, { views: [view({ address: null, addressCheck: "unknown", target: { type: "notify-target", id: null, name: "team-chat" } })] });
  await expect(page.getByTestId("secret-host")).toHaveText("team-chat");
  await expect(page.getByTestId("secret-address")).toHaveCount(0);
  await expect(page.getByTestId("secret-address-hidden")).toContainText("secret itself");
  await expect(field(page)).toBeVisible();
});

const SHOTS = process.env.SHOTS;
const SIZES = [[320, 568, true], [390, 844, true], [820, 1180, true], [1440, 900, false]] as const;
const PICTURES: [string, Answer][] = [
  ["waiting-long", view({ address: LONG_ADDRESS, replaces: true, addressCheck: "unknown" })],
  ["unofficial", unofficial()],
  ["long-host", unofficial({ address: LONG_HOST })],
  ["internal", view({ address: "http://tracker.build.internal:8080/api", addressCheck: "unknown", target: { type: "http-connection", id: "c2", name: "build-tracker" }, detail: { kind: "http-connection-header", header: "X-Api-Key", format: "raw", connection: { kind: "custom" as never, deployment: null, methods: ["GET"], internal: true } } })],
  ["stored", ended("stored")],
  ["expired", ended("expired")],
  ["other-account", refusal(404, "SECRET_REQUEST_NOT_FOUND")],
];
test.describe("pictures", () => {
  test.skip(!SHOTS, "pictures are taken when SHOTS names a folder");
  for (const [width, height, touch] of SIZES) {
    test(`at ${width}x${height}`, async ({ browser, baseURL }) => {
      test.setTimeout(180_000);
      for (const lang of ["ko", "en"]) {
        for (const theme of ["light", "dark"]) {
          for (const [name, given] of PICTURES) {
            const context = await browser.newContext({ baseURL, viewport: { width, height }, hasTouch: touch, isMobile: touch, timezoneId: "UTC" });
            const page = await context.newPage();
            await open(page, { views: [given] }, `?lang=${lang}${theme === "dark" ? "&dark" : ""}`);
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
            await page.screenshot({ path: `${SHOTS}/${name}-${width}x${height}-${lang}-${theme}.png`, fullPage: true });
            await context.close();
          }
        }
      }
    });
  }
});
