import { readFileSync } from "node:fs";
import { expect, test, type Page, type Request } from "@playwright/test";
import type { SecretRequestView } from "@pdmux/core";
import { CHOICES, cloudflare, DIGEST, ended, FULL_HOSTS, hostCredential, HOSTS, ID, LONG_ADDRESS, LONG_HOST, NEW_WEBHOOK, refusal, slack, stored, telegram, unofficial, view, vmProvider, webhook } from "./answers";

const VALUE = "ghp_MARKED0000secret1111value2222";
type Answer = SecretRequestView | { status: number; body: string } | "down";
interface Given {
  views: Answer[];
  post?: { status: number; body: string } | "down";
  /** The answer of `…/choices`; the choices of the fixture by default. */
  choices?: { status: number; body: string };
  /** How long the value's answer takes. */
  delay?: number;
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
  const headers = { "Cache-Control": "no-store" };
  await page.route(`**/api/secret-requests/${ID}`, async (route) => {
    const next = views.length > 1 ? views.shift()! : views[0]!;
    if (next === "down") return route.abort();
    if ("status" in next) return route.fulfill({ status: next.status, headers, contentType: "application/json", body: next.body });
    return route.fulfill({ json: next, headers });
  });
  await page.route(`**/api/secret-requests/${ID}/value`, async (route) => {
    posts.push(route.request());
    if (given.delay) await new Promise((resolve) => setTimeout(resolve, given.delay));
    const answer = given.post ?? { status: 200, body: JSON.stringify(stored()) };
    if (answer === "down") return route.abort();
    return route.fulfill({ status: answer.status, headers, contentType: "application/json", body: answer.body });
  });
  await page.route(`**/api/secret-requests/${ID}/choices`, async (route) => {
    posts.push(route.request());
    const answer = given.choices ?? { status: 200, body: JSON.stringify(CHOICES) };
    return route.fulfill({ status: answer.status, headers, contentType: "application/json", body: answer.body });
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
async function nowhere(page: Page, said: string[], value = VALUE): Promise<void> {
  const kept = await page.evaluate(() => [location.href, JSON.stringify(localStorage), JSON.stringify(sessionStorage), document.cookie, document.body.innerHTML, ...[...document.querySelectorAll("input")].map((one) => one.value)]);
  for (const text of [...kept, ...said]) expect(text).not.toContain(value);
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
  for (const [id, text] of [["header", "Authorization"], ["methods", "GET, POST"], ["asked", "10:00 AM"], ["organization", "Your own hosts"]]) await expect(page.getByTestId(`secret-fact-${id}`)).toHaveText(text!);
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
const fewer = { ...hostCredential().detail, hosts: HOSTS.slice(0, 1) } as SecretRequestView["detail"];
const unsigned = webhook({ digest: OTHER, detail: { kind: "workflow-webhook", workflow: { enabled: true, signature: false } } });
for (const [what, before, after, words] of [
  ["a header's address", unofficial(), unofficial({ digest: OTHER, replaces: true }), "nothing was saved"],
  ["a credential's hosts", hostCredential({ detail: fewer }), hostCredential({ digest: OTHER }), "nothing was saved"],
  ["a webhook's signature", webhook(), unsigned, "no new address was made"],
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
    if (before.detail.kind === "host-credential") await expect(page.getByTestId("secret-destination")).toContainText(HOSTS[4]!.label);
    if (before.kind === "workflow-webhook") await expect(page.getByTestId("secret-fact-signature")).toContainText("Whoever has the address");
    else {
      await expect(field(page)).toHaveValue("");
      await expect(save(page)).toBeDisabled();
    }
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

const WEBHOOK_STORED = { status: 200, body: JSON.stringify({ ...stored(true), webhook: NEW_WEBHOOK }) };
const described = async (page: Page): Promise<string> => {
  const id = await save(page).getAttribute("aria-describedby");
  return id ? await page.locator(`#${id}`).innerText() : "";
};
async function pick(page: Page, trigger: string, option: string): Promise<void> {
  await page.getByTestId(trigger).click();
  await page.getByRole("option", { name: option }).click();
}
async function toStepTwo(page: Page): Promise<void> {
  await field(page).fill(VALUE);
  await save(page).click();
  await expect(page.getByTestId("secret-zone")).toBeVisible();
}

test("[TC-PDMCP-543] a button that cannot be pressed yet names what it waits for", async ({ page }) => {
  await open(page, { views: [unofficial()] });
  expect(await described(page)).toBe("I checked the address. Send the value there.");
  await page.getByTestId("secret-confirm").click();
  expect(await described(page)).toContain("Authorization");
  await field(page).fill(VALUE);
  await expect(save(page)).not.toHaveAttribute("aria-describedby");
});

test("[TC-PDMCP-551] a new Slack target shows the channel, why the address is hidden, and what it does", async ({ page }) => {
  const { posts, said } = await open(page, { views: [slack()] });
  await expect(host(page)).toHaveText("Slack");
  await expect(page.getByTestId("secret-address")).toHaveCount(0);
  await expect(page.getByTestId("secret-address-hidden")).toContainText("the value you enter");
  await expect(page.getByTestId("secret-fact-target")).toHaveText("team-chat");
  await expect(page.getByTestId("secret-name-note")).toHaveText("Name given by the request");
  await expect(page.getByTestId("secret-fact-action")).toHaveText("Makes a new notification target");
  await expect(page.getByLabel("Webhook URL")).toHaveAttribute("type", "password");
  await page.getByTestId("secret-details").click();
  await expect(page.getByTestId("secret-fact-organization")).toHaveText("The whole server");
  await field(page).fill(VALUE);
  await save(page).click();
  await expect(state(page)).toContainText("was saved");
  expect(posts[0]!.postDataJSON()).toEqual({ values: { webhookUrl: VALUE }, digest: DIGEST });
  await nowhere(page, said);
});

test("[TC-PDMCP-551] a stored address that stays is said to stay", async ({ page }) => {
  await open(page, { views: [slack({ replaces: true, fields: [{ name: "signingSecret", maxLength: 256 }], detail: { kind: "notification-target", action: "replace", channel: "webhook", addressHidden: "stored", target: { enabled: false, settings: {} } } })] });
  await expect(host(page)).toHaveText("Webhook");
  await expect(page.getByTestId("secret-address-hidden")).toContainText("It stays as it is");
  await expect(page.getByTestId("secret-fact-action")).toHaveText("Changes the secret only");
  await expect(page.getByTestId("secret-fact-off")).toHaveText("Turned off");
});

test("[TC-PDMCP-543] two secrets are two fields, and the chat that receives is in the open", async ({ page }) => {
  const detail = { kind: "notification-target" as const, action: "create" as const, channel: "pushover", addressHidden: null, target: { enabled: true, settings: {} } };
  const { posts } = await open(page, { views: [telegram({ address: "https://api.pushover.net", fields: [{ name: "token", maxLength: 64 }, { name: "userKey", maxLength: 64 }], detail })] });
  await page.getByLabel("Token").fill("first-secret");
  expect(await described(page)).toBe("User or group key");
  await page.getByLabel("User or group key").fill("second-secret");
  await save(page).click();
  await expect(state(page)).toContainText("was saved");
  expect(posts[0]!.postDataJSON()).toEqual({ values: { token: "first-secret", userKey: "second-secret" }, digest: DIGEST });
  await page.unrouteAll();
  await open(page, { views: [telegram()] });
  await expect(host(page)).toHaveText("api.telegram.org");
  await expect(page.getByTestId("secret-fact-chatId")).toHaveText("-1001234567890");
});

const KIND_REFUSED = [
  ["a name taken meanwhile", slack(), 409, "TARGET_NAME_TAKEN", "of this name"],
  ["another secret stored beside", slack(), 400, "TARGET_SECRET_REQUIRED", "Another secret was stored"],
  ["the provider refusing the secret", vmProvider(), 502, "VM_PROVIDER_AUTH_FAILED", "did not accept the secret"],
  ["a token that may not", vmProvider(), 502, "VM_PROVIDER_FORBIDDEN", "may not do"],
  ["a request refused", vmProvider(), 502, "VM_PROVIDER_REQUEST_FAILED", "refused the request"],
  ["a provider out of reach", vmProvider(), 502, "VM_PROVIDER_UNAVAILABLE", "could not be reached"],
  ["a provider too slow", vmProvider(), 502, "VM_PROVIDER_TIMEOUT", "in time"],
  ["another certificate", vmProvider(), 502, "VM_PROVIDER_TLS_FAILED", "certificate"],
  ["an address inside the network [TC-PDVM-053]", vmProvider(), 403, "VM_PROVIDER_ADDRESS_PRIVATE", "add it to an organization"],
  ["a provider's name taken", vmProvider(), 409, "VM_PROVIDER_NAME_TAKEN", "of this name"],
  ["an unconfirmed provider's host", hostCredential(), 409, "VM_PROVIDER_UNCONFIRMED", "not confirmed"],
  ["a full host", hostCredential(), 409, "CREDENTIAL_LIMIT", "most credentials"],
] as const;
for (const [what, given, status, code, words] of KIND_REFUSED) {
  test(`[TC-PDMCP-545] after a refusal for ${what} the field is empty and takes it again`, async ({ page }) => {
    const { said } = await open(page, { views: [given], post: refusal(status, code) });
    await field(page).fill(VALUE);
    await save(page).click();
    await expect(failure(page)).toContainText(words);
    await expect(field(page)).toHaveValue("");
    await expect(field(page)).toBeEnabled();
    await nowhere(page, said);
  });
}

const BAD_VALUES = [["not-url", "http://"], ["private-address", "inside the network"], ["characters", "cannot be stored"], ["too-short", "at least 8"]] as const;
for (const [problem, words] of BAD_VALUES) {
  test(`[TC-PDMCP-545] a value refused as ${problem} is said so`, async ({ page }) => {
    await open(page, { views: [slack()], post: refusal(400, "SECRET_VALUE_INVALID", { field: "webhookUrl", problem }) });
    await field(page).fill(VALUE);
    await save(page).click();
    await expect(failure(page)).toContainText(words);
    await expect(field(page)).toHaveValue("");
  });
}

test("[TC-PDMCP-545] a request for a server administrator says so", async ({ page }) => {
  await open(page, { views: [refusal(403, "ADMIN_REQUIRED")] });
  await expect(page.getByTestId("secret-problem")).toContainText("server administrator");
});

test("[TC-PDMCP-545] a VM secret is said to be tried, shows progress up to 15 s, and says what is unconfirmed", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-12-25T10:00:00.000Z") });
  moving.add(page);
  const { posts } = await open(page, { views: [vmProvider()], delay: 3000 });
  await expect(page.getByTestId("secret-will-try")).toContainText("15 seconds");
  await expect(host(page)).toHaveText("pve.example.com:8006");
  await expect(page.getByTestId("secret-fact-tokenId")).toHaveText("pdmux@pve!build");
  expect(posts).toHaveLength(0);
  await expect(page.getByTestId("secret-unconfirmed")).toHaveCount(0);
  await field(page).fill(VALUE);
  await save(page).click();
  await expect(page.getByTestId("secret-trying")).toContainText("0 s");
  await page.clock.runFor(2000);
  await expect(page.getByTestId("secret-trying")).toContainText("2 s");
  await page.clock.runFor(20_000);
  await expect(page.getByTestId("secret-trying")).toContainText("15 s");
  await expect(state(page)).toContainText("was saved");
  await expect(page.getByTestId("secret-unconfirmed")).toContainText("no host credentials");
});

test("[TC-PDMCP-545] a confirmed provider says nothing of confirmation after storing", async ({ page }) => {
  await open(page, { views: [vmProvider({ replaces: true }, true)] });
  await field(page).fill(VALUE);
  await save(page).click();
  await expect(state(page)).toContainText("was saved");
  await expect(page.getByTestId("secret-unconfirmed")).toHaveCount(0);
});

test("[TC-PDMCP-553] a Cloudflare token is entered first, then the domain and the policy of its account", async ({ page }) => {
  const { posts, said } = await open(page, { views: [cloudflare({ replaces: true, detail: { kind: "cloudflare-token", connection: { zoneName: "old.example", baseDomain: "apps.old.example", accessPolicyName: "Old staff" } } })] });
  await expect(host(page)).toHaveText("api.cloudflare.com");
  await expect(page.getByTestId("secret-fact-current")).toContainText("apps.old.example");
  await expect(page.getByTestId("secret-input")).toHaveCount(1);
  await expect(save(page)).toHaveText("Next");
  await expect(save(page)).toBeDisabled();
  expect(await described(page)).toBe("Cloudflare API token");
  await field(page).fill(VALUE);
  await field(page).press("Enter");
  await expect(page.getByTestId("secret-zone")).toBeVisible();
  expect(posts.map((one) => [new URL(one.url()).pathname.split("/").at(-1), one.postDataJSON()])).toEqual([["choices", { values: { apiToken: VALUE } }]]);
  // The token stays with the form and is drawn nowhere.
  await expect(page.getByTestId("secret-input")).toHaveCount(0);
  await nowhere(page, said);
  await expect(save(page)).toBeDisabled();
  expect((await page.getByTestId("secret-token-again").boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await pick(page, "secret-zone", "example.net (Lab)");
  await expect(page.getByTestId("secret-domain")).toHaveValue("example.net");
  await page.getByTestId("secret-policy").click();
  await expect(page.getByRole("option")).toHaveText(["Lab members"]);
  await page.keyboard.press("Escape");
  await page.getByTestId("secret-domain").fill("apps.example.org");
  await expect(page.locator("#secret-domain-rule")).toContainText("end with .example.net");
  await expect(save(page)).toBeDisabled();
  await page.getByTestId("secret-domain").fill("apps.example.net");
  await save(page).click();
  await expect(state(page)).toContainText("was saved");
  expect(posts[1]!.postDataJSON()).toEqual({ values: { apiToken: VALUE, zoneId: "z2", baseDomain: "apps.example.net", accessPolicyId: "p2" }, digest: DIGEST });
  await nowhere(page, said);
});

const CLOUDFLARE_REFUSED = [
  ["CLOUDFLARE_REQUEST_FAILED", 502, "did not accept the token"],
  ["CLOUDFLARE_UNAVAILABLE", 502, "could not be reached"],
  ["CLOUDFLARE_IN_USE", 409, "exposed over the present connection"],
] as const;
for (const [code, status, words] of CLOUDFLARE_REFUSED) {
  test(`[TC-PDMCP-553] a token refused as ${code} is emptied`, async ({ page }) => {
    const { said } = await open(page, { views: [cloudflare()], choices: refusal(status, code) });
    await field(page).fill(VALUE);
    await save(page).click();
    await expect(failure(page)).toContainText(words);
    await expect(field(page)).toHaveValue("");
    await expect(page.getByTestId("secret-zone")).toHaveCount(0);
    await nowhere(page, said);
  });
}

for (const [code, words] of [["CLOUDFLARE_ZONE_INVALID", "Zone cannot be used"], ["CLOUDFLARE_DOMAIN_INVALID", "does not belong"], ["CLOUDFLARE_POLICY_INVALID", "policy cannot be used"]] as const) {
  test(`[TC-PDMCP-553] after ${code} nothing of the token is left and it is asked again`, async ({ page }) => {
    const { said } = await open(page, { views: [cloudflare()], post: refusal(400, code) });
    await toStepTwo(page);
    await pick(page, "secret-zone", "example.com (Platform)");
    await save(page).click();
    await expect(failure(page)).toContainText(words);
    await expect(field(page)).toHaveValue("");
    await expect(page.getByTestId("secret-zone")).toHaveCount(0);
    await nowhere(page, said);
  });
}

test("[TC-PDMCP-554] how many hosts is large, every name is there, and the input follows close", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, { views: [hostCredential()] });
  await expect(host(page)).toHaveText("Goes to 10 hosts");
  expect(await host(page).evaluate((one) => [getComputedStyle(one).fontSize, getComputedStyle(one).fontWeight])).toEqual(["20px", "600"]);
  const receiving = HOSTS.filter((one) => one.outcome === "deliver").map((one) => one.label);
  const names = page.getByTestId("secret-hosts").locator("li");
  await expect(names).toHaveText(receiving);
  const drawn = await names.evaluateAll((list) => list.map((one) => [getComputedStyle(one).fontSize, one.scrollWidth <= one.clientWidth && one.scrollHeight <= one.clientHeight + 1]));
  expect(drawn).toEqual(receiving.map(() => ["13px", true]));
  await expect(page.getByTestId("secret-hosts-left-title")).toHaveText("2 hosts do not receive it");
  await expect(page.getByTestId("secret-hosts-left").locator("li")).toHaveText([/build-linux-03.*another credential assigned/s, /staging-api.*same place/s]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await expect(page.getByTestId("secret-warning-tags")).toContainText("build, release");
  await expect(page.getByTestId("secret-warning-overwrite")).toContainText(".ssh/deploy_key");
  await expect(page.getByTestId("secret-name-note")).toBeVisible();
  const overwrite = (await page.getByTestId("secret-warning-overwrite").boundingBox())!;
  const input = (await field(page).boundingBox())!;
  const label = (await page.locator("#secret-label-value").boundingBox())!;
  expect(label.y - (overwrite.y + overwrite.height)).toBeLessThanOrEqual(10);
  console.log(`host credential with 12 hosts at 390x844: the input starts at ${Math.round(input.y)}`);
  expect(input.y).toBeLessThan(844);
});

test("[TC-PDMCP-554] a full host is said at the top, and nothing can be typed or saved", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { posts } = await open(page, { views: [hostCredential({}, FULL_HOSTS)] });
  await expect(page.getByTestId("secret-full")).toContainText("(16): docs-server");
  await expect(page.getByTestId("secret-full")).toContainText("Remove one");
  await expect(field(page)).toBeDisabled();
  await expect(save(page)).toBeDisabled();
  expect(await described(page)).toContain("docs-server");
  await expect(host(page)).toHaveText("Goes to 9 hosts");
  await expect(page.getByTestId("secret-hosts").locator("li")).toHaveCount(9);
  await expect(page.getByTestId("secret-hosts-left-title")).toHaveText("3 hosts do not receive it");
  const top = (await page.getByTestId("secret-full").boundingBox())!.y;
  expect(top).toBeLessThan((await page.getByTestId("secret-destination").boundingBox())!.y);
  await page.getByTestId("secret-form").evaluate((form: HTMLFormElement) => form.requestSubmit());
  expect(posts).toHaveLength(0);
  console.log(`full host at 390x844: the input starts at ${Math.round((await field(page).boundingBox())!.y)}`);
});

test("[TC-PDMCP-554] a value of several lines is sent as it was entered, from a masked field", async ({ page }) => {
  const key = `-----BEGIN KEY-----\n  ${VALUE}\n-----END KEY-----\n`;
  const { posts, said } = await open(page, { views: [hostCredential({}, [])] });
  await expect(host(page)).toHaveText("No host receives it now.");
  expect(await field(page).evaluate((one) => [one.tagName, getComputedStyle(one).getPropertyValue("-webkit-text-security")])).toEqual(["TEXTAREA", "disc"]);
  await expect(field(page)).not.toHaveAttribute("name");
  await field(page).fill(key);
  await save(page).click();
  await expect(state(page)).toContainText("was saved");
  expect(posts[0]!.postDataJSON()).toEqual({ values: { value: key }, digest: DIGEST });
  await nowhere(page, said);
});

test("[TC-PDMCP-554] hosts added since the request are said to be why it ended", async ({ page }) => {
  await open(page, { views: [hostCredential({ state: "address-changed" })] });
  await expect(state(page)).toContainText("changed after the AI asked");
  await expect(state(page)).toContainText("hosts or files");
  await expect(field(page)).toHaveCount(0);
});

test("[TC-PDMCP-556] a webhook has a button, and what it makes is shown once with copy buttons", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, permissions: ["clipboard-read", "clipboard-write"] });
  const page = await context.newPage();
  const { posts, said } = await open(page, { views: [webhook({ replaces: true })], post: WEBHOOK_STORED });
  await expect(page.getByTestId("secret-webhook-before")).toContainText("stops working at once");
  // Grey only until the page is ready.
  await expect(save(page)).toBeEnabled();
  await expect(page.locator("input, textarea")).toHaveCount(0);
  await expect(page.getByTestId("secret-webhook")).toHaveCount(0);
  await expect(save(page)).toHaveText("Make a new address");
  await save(page).click();
  const url = `${baseURL}${NEW_WEBHOOK.url}`;
  await expect(page.getByTestId("secret-webhook-url")).toHaveText(url);
  await expect(page.getByTestId("secret-webhook-secret")).toHaveText(NEW_WEBHOOK.secret!);
  await expect(save(page)).toHaveCount(0);
  expect(posts.map((one) => one.postDataJSON())).toEqual([{ values: {}, digest: DIGEST }]);
  // One box says both, the workflow is one line, and the facts are folded away.
  await expect(page.getByTestId("secret-state")).toContainText("was made");
  await expect(page.getByTestId("secret-state")).toContainText("cannot see these again");
  await expect(page.getByTestId("secret-workflow-name")).toHaveText("Deploy on push");
  await expect(page.getByTestId("secret-destination")).toHaveCount(0);
  await expect(page.getByTestId("secret-fact-key")).toBeHidden();
  for (const [id, text, label] of [["url", url, "New address"], ["secret", NEW_WEBHOOK.secret!, "Signing secret"]]) {
    const button = page.getByTestId(`secret-copy-${id}`);
    const box = (await button.boundingBox())!;
    const value = (await page.getByTestId(`secret-webhook-${id}`).boundingBox())!;
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(box.x).toBeGreaterThanOrEqual(value.x + value.width);
    await button.click();
    await expect(button).toContainText("Copied");
    await expect(page.getByTestId("secret-copy-said")).toHaveText(`${label}: Copied`);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(text);
  }
  const elsewhere = await page.evaluate(() => [location.href, JSON.stringify(localStorage), JSON.stringify(sessionStorage), document.cookie]);
  for (const text of [...elsewhere, ...said]) for (const made of [NEW_WEBHOOK.url, NEW_WEBHOOK.secret!]) expect(text).not.toContain(made);
  await context.close();
});

test("[TC-PDMCP-556] leaving the shown address asks first, and nothing asks before the press", async ({ page }) => {
  const leaving = () => page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true })));
  const within = () => page.evaluate(() => (window as unknown as { navigate: () => boolean }).navigate());
  await open(page, { views: [webhook()], post: WEBHOOK_STORED });
  expect(await leaving()).toBe(false);
  await save(page).click();
  await expect(page.getByTestId("secret-webhook")).toBeVisible();
  expect(await leaving()).toBe(true);
  const asked: string[] = [];
  page.once("dialog", (dialog) => { asked.push(dialog.message()); void dialog.dismiss(); });
  expect(await within()).toBe(false);
  expect(asked).toEqual([expect.stringContaining("cannot be shown again")]);
  page.once("dialog", (dialog) => void dialog.accept());
  expect(await within()).toBe(true);
});

test("[TC-PDMCP-556] a second press in the same moment sends nothing", async ({ page }) => {
  const { posts } = await open(page, { views: [webhook()], post: WEBHOOK_STORED, delay: 300 });
  await page.getByTestId("secret-form").evaluate((form: HTMLFormElement) => { form.requestSubmit(); form.requestSubmit(); });
  await expect(page.getByTestId("secret-webhook")).toBeVisible();
  expect(posts).toHaveLength(1);
});

test("[TC-PDMCP-556] an answer that was lost is said so, with the way to make another", async ({ page }) => {
  await open(page, { views: [webhook(), webhook({ state: "stored", endedAt: "2026-12-25T10:04:00.000Z" })], post: "down" });
  await save(page).click();
  await expect(state(page)).toContainText("made and shown once");
  await expect(page.getByTestId("secret-webhook")).toHaveCount(0);
  await expect(page.getByTestId("secret-open-workflow")).toHaveAttribute("href", "/workflows/w1");
});

test("[TC-PDMCP-556] a press that did not arrive can be repeated", async ({ page }) => {
  await open(page, { views: [webhook()], post: "down" });
  await save(page).click();
  await expect(failure(page)).toHaveText("No new address was made. Press the button again.");
  await expect(save(page)).toBeEnabled();
});

const SAVED_AT = "2026-12-25T10:04:00.000Z";
const CLOSED = refusal(409, "SECRET_REQUEST_CLOSED", { state: "stored" });
const card = (page: Page) => page.getByTestId("secret-destination");
type Words = { secretRequest: { state: Record<"notSaved" | "notSavedNoTime", string>; destinationSaved: string } };
/** What the second tab says, from the language's catalog. */
const AT = ["en", "ko"].map((lang) => {
  const { secretRequest: words } = JSON.parse(readFileSync(new URL(`../../src/lib/i18n/catalogs/app/${lang}.json`, import.meta.url), "utf8")) as Words;
  const at = new Intl.DateTimeFormat(lang, { timeZone: "UTC", hour: "numeric", minute: "2-digit" }).format(new Date(SAVED_AT));
  return [lang, words.state.notSaved.replace("{time}", at), words.state.notSavedNoTime, words.destinationSaved] as const;
});

for (const [lang, timed, untimed, label] of AT) {
  test(`[TC-PDMCP-565] the second tab hears that its value was not saved, and when the first was (${lang})`, async ({ page }) => {
    const { said } = await open(page, { views: [view(), ended("stored")], post: CLOSED }, `?lang=${lang}`);
    await field(page).fill(VALUE);
    await save(page).click();
    await expect(state(page)).toHaveText(timed);
    await expect(card(page)).toContainText(label);
    await expect(page.getByTestId("secret-form")).toHaveCount(0);
    await nowhere(page, said);
  });

  test(`[TC-PDMCP-565] without a time the second tab says it in a sentence that needs none (${lang})`, async ({ page }) => {
    await open(page, { views: [view(), "down"], post: CLOSED }, `?lang=${lang}`);
    await field(page).fill(VALUE);
    await save(page).click();
    await expect(state(page)).toHaveText(untimed);
  });
}

test("[TC-PDMCP-565] a second webhook press shows no address and says where the first can be seen", async ({ page }) => {
  await open(page, { views: [webhook(), webhook({ state: "stored", endedAt: SAVED_AT })], post: CLOSED });
  await save(page).click();
  await expect(state(page)).toHaveText("No address was made now. One was already made at 10:04 AM, and it can be seen only where it was made. If you do not have it, make another on the workflow’s page or ask the AI again.");
  await expect(page.getByTestId("secret-webhook")).toHaveCount(0);
  await expect(card(page)).toContainText("A new address was made for this workflow");
  await page.unrouteAll();
  await open(page, { views: [webhook(), "down"], post: CLOSED });
  await save(page).click();
  await expect(state(page)).toHaveText("No address was made now. One was already made, and it can be seen only where it was made. If you do not have it, make another on the workflow’s page or ask the AI again.");
});

const LABELS: [string, SecretRequestView, string, string][] = [
  ["a header", view(), "The value you enter is sent to", "Where the saved value is sent"],
  ["a notification target", slack(), "The value you enter is sent to", "Where the saved value is sent"],
  ["a VM provider", vmProvider(), "The value you enter is sent to", "Where the saved value is sent"],
  ["a Cloudflare token", cloudflare(), "The value you enter is sent to", "Where the saved value is sent"],
  ["a host credential", hostCredential(), "The value you enter is delivered to these hosts", "Hosts that get the saved value"],
  ["a webhook", webhook(), "A new address is made for this workflow", "A new address was made for this workflow"],
];
for (const [what, waiting, before, after] of LABELS) {
  test(`[TC-PDMCP-565] the card of ${what} claims nothing has gone out once it is stored`, async ({ page }) => {
    await open(page, { views: [waiting] });
    await expect(card(page).locator("p").first()).toHaveText(before);
    await page.unrouteAll();
    await open(page, { views: [{ ...waiting, state: "stored", replaces: false, endedAt: SAVED_AT }] });
    await expect(card(page).locator("p").first()).toHaveText(after);
    await expect(card(page)).not.toContainText(/cannot be shown beforehand|The value goes to|know the address/);
    await expect(page.getByTestId("secret-request")).not.toContainText(/was sent|Sent to|Went to/);
    if (waiting.kind === "host-credential") {
      await expect(host(page)).toHaveText(/^Goes to \d+ hosts$/);
      await expect(page.getByTestId("secret-facts")).toContainText("Goes to");
    }
  });
}

const SHOTS = process.env.SHOTS;
const SIZES = [[320, 568, true], [390, 844, true], [820, 1180, true], [1440, 900, false]] as const;
type Act = (page: Page) => Promise<void>;
const stepTwo: Act = async (page) => {
  await toStepTwo(page);
  await pick(page, "secret-zone", "example.com (Platform)");
  await expect(page.getByRole("option")).toHaveCount(0);
};
const press: Act = async (page) => {
  await save(page).click();
  await expect(page.getByTestId("secret-webhook")).toBeVisible();
};
const late: Act = async (page) => {
  await field(page).fill(VALUE);
  await save(page).click();
  await expect(page.getByTestId("secret-form")).toHaveCount(0);
};
const pressLate: Act = async (page) => {
  await save(page).click();
  await expect(page.getByTestId("secret-form")).toHaveCount(0);
};
const PICTURES: [string, Answer, Act?, Partial<Given>?][] = [
  ["waiting-long", view({ address: LONG_ADDRESS, replaces: true, addressCheck: "unknown" })],
  ["unofficial", unofficial()],
  ["long-host", unofficial({ address: LONG_HOST })],
  ["internal", view({ address: "http://tracker.build.internal:8080/api", addressCheck: "unknown", target: { type: "http-connection", id: "c2", name: "build-tracker" }, detail: { kind: "http-connection-header", header: "X-Api-Key", format: "raw", connection: { kind: "custom" as never, deployment: null, methods: ["GET"], internal: true } } })],
  ["stored", ended("stored")],
  ["second-tab", view(), late, { views: [view(), ended("stored")], post: CLOSED }],
  ["second-tab-no-time", view(), late, { views: [view(), "down"], post: CLOSED }],
  ["second-press", webhook(), pressLate, { views: [webhook(), webhook({ state: "stored", endedAt: "2026-12-25T10:04:00.000Z" })], post: CLOSED }],
  ["stored-hosts", hostCredential({ state: "stored", endedAt: "2026-12-25T10:04:00.000Z" })],
  ["stored-slack", slack({ state: "stored", endedAt: "2026-12-25T10:04:00.000Z" })],
  ["expired", ended("expired")],
  ["other-account", refusal(404, "SECRET_REQUEST_NOT_FOUND")],
  ["cloudflare-step-two", cloudflare(), stepTwo],
  ["host-credential", hostCredential()],
  ["host-credential-full", hostCredential({}, FULL_HOSTS)],
  ["webhook-before", webhook()],
  ["webhook-after", webhook(), press, { post: WEBHOOK_STORED }],
  ["slack-hidden", slack()],
  ["telegram", telegram()],
  ["vm-provider", vmProvider()],
  ["cloudflare-step-one", cloudflare()],
];
/** `SHOTS_QUICK` takes the pictures a design is agreed with, in Korean and light at two sizes. */
const QUICK = process.env.SHOTS_QUICK ? ["cloudflare-step-two", "host-credential", "webhook-before", "webhook-after", "slack-hidden"] : null;
test.describe("pictures", () => {
  test.skip(!SHOTS, "pictures are taken when SHOTS names a folder");
  for (const [width, height, touch] of SIZES.filter(([width]) => !QUICK || width === 390 || width === 1440)) {
    test(`at ${width}x${height}`, async ({ browser, baseURL }) => {
      test.setTimeout(180_000);
      for (const lang of QUICK ? ["ko"] : ["ko", "en"]) {
        for (const theme of QUICK ? ["light"] : ["light", "dark"]) {
          for (const [name, given, act, more] of PICTURES.filter(([name]) => !QUICK || QUICK.includes(name))) {
            const context = await browser.newContext({ baseURL, viewport: { width, height }, hasTouch: touch, isMobile: touch, timezoneId: "UTC" });
            const page = await context.newPage();
            await open(page, { views: [given], ...more }, `?lang=${lang}${theme === "dark" ? "&dark" : ""}`);
            if (act) await act(page);
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
            await page.screenshot({ path: `${SHOTS}/${name}-${width}x${height}-${lang}-${theme}.png`, fullPage: true });
            await context.close();
          }
        }
      }
    });
  }
});
