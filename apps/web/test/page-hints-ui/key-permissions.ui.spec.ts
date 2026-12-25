import { readFileSync } from "node:fs";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { serve } from "./server";

/**
 * The extra permissions of API keys, in the settings' CLI access page in a real browser, with answers in the shape of
 * `GET /account/api-key-permissions`. `SHOTS=<folder>` also keeps pictures.
 */
type Lang = "en" | "ko";
type Name = "hosts:credentials" | "hosts:ai-sign-in" | "hosts:ai-cli" | "runs:override" | "conversations:use" | "teams:share" | "users:approve" | "teams:manage" | "organizations:invite";
type Tier = "read" | "write" | "admin";
interface Words { apiKeys: { tiers: Record<Tier, string> }; keyPermissions: Record<"notAdmin" | "keysOff" | "noKey" | "unread" | "ended" | "takeBack" | "needs" | "days", string> & { name: Record<Name, string>; risk: Record<Name, string>; confirm: { leaked: string; stays: Partial<Record<Name, string>> }; errors: Record<string, string> } }
const WORDS = Object.fromEntries((["en", "ko"] as const).map((lang) => [lang, JSON.parse(readFileSync(new URL(`../../src/lib/i18n/catalogs/app/${lang}.json`, import.meta.url), "utf8")) as Words])) as Record<Lang, Words>;
const TIERS = Object.fromEntries((["en", "ko"] as const).map((lang) => [lang, (JSON.parse(readFileSync(new URL(`../../src/lib/i18n/catalogs/admin-dashboard/${lang}.json`, import.meta.url), "utf8")) as Words).apiKeys.tiers])) as Record<Lang, Record<Tier, string>>;

const PERMISSIONS: { name: Name; tier: Tier }[] = [
  { name: "hosts:credentials", tier: "admin" }, { name: "hosts:ai-sign-in", tier: "admin" }, { name: "hosts:ai-cli", tier: "admin" },
  { name: "runs:override", tier: "write" }, { name: "conversations:use", tier: "write" }, { name: "teams:share", tier: "write" },
  { name: "users:approve", tier: "admin" },
  { name: "teams:manage", tier: "admin" }, { name: "organizations:invite", tier: "admin" },
];
const day = (days: number): string => new Date(Date.now() + days * 86_400_000).toISOString();
const held = (id: string, name: Name, days: number) => ({ id, name, grantedAt: day(days - 7), expiresAt: day(days) });
const key = (id: string, name: string, tier: Tier | null, permissions: ReturnType<typeof held>[] = [], usable = true) => ({ id, name, start: "pdk_ab", tier, usable, permissions });
const LONG = "nightly-deployment-and-release-coordination-key-of-the-platform-t"; // 64 characters and one word
const answer = (keys: ReturnType<typeof key>[], more: Record<string, unknown> = {}) => ({ enabled: true, mayGive: true, days: [1, 7, 30, 90], permissions: PERMISSIONS, keys, ...more });

const MANY = Array.from({ length: 24 }, (_, index) => key(`k${index}`, `build runner ${index + 1}`, "admin", index < PERMISSIONS.length ? [held(`m${index}`, PERMISSIONS[index]!.name, index + 1)] : []));
const STATES: Record<string, ReturnType<typeof answer>> = {
  // As the server answers today: every group is open.
  today: answer([key("k1", "deploy", "admin", [held("t1", "runs:override", 6)]), key("k2", "reader", "read")], { permissions: PERMISSIONS }),
  many: answer(MANY),
  long: answer([key("k1", LONG, "admin", PERMISSIONS.map(({ name }, index) => held(`l${index}`, name, 90)))]),
  expired: answer([key("k1", "deploy", "admin", [held("e1", "hosts:credentials", -1), held("e2", "runs:override", 6)]), key("k2", "old laptop", "write", [held("e3", "teams:share", 2)], false)]),
  "tier-low": answer([key("k1", "reader", "write")]),
  "not-admin": answer([key("k1", "deploy", "admin", [held("n1", "runs:override", 6)])], { mayGive: false }),
};
const AT = "/account/api-key-permissions";

async function open(page: Page, list: unknown, query = ""): Promise<Locator> {
  await serve(page, { [`GET ${AT}`]: list });
  await page.goto(`/?part=settings&tab=access${query}`);
  const card = page.getByTestId("key-permissions");
  await card.scrollIntoViewIfNeeded();
  return card;
}

/** Nothing sticks out of the card to the side, and no two of the texts and controls of one row lie on each other. */
async function sits(card: Locator): Promise<void> {
  const faults = await card.evaluate((root) => {
    const box = root.getBoundingClientRect();
    const found: string[] = [];
    for (const element of root.querySelectorAll<HTMLElement>("span, p, button, label, li")) {
      const at = element.getBoundingClientRect();
      if (at.width > 0 && (at.left < box.left - 1 || at.right > box.right + 1)) found.push(`outside: ${element.textContent?.slice(0, 40)}`);
    }
    for (const row of root.querySelectorAll("[data-testid='key-permission-held']")) {
      const parts = [...row.children].map((child) => child.getBoundingClientRect());
      if (parts.some((part, index) => index > 0 && part.left < parts[index - 1]!.right - 1)) found.push(`over each other: ${row.textContent?.slice(0, 40)}`);
      if (parts[0]!.width < 100) found.push(`no room for the name: ${row.textContent?.slice(0, 40)}`);
    }
    if (root.scrollWidth > root.clientWidth + 1) found.push("the card scrolls sideways");
    return found;
  });
  expect(faults).toEqual([]);
}

for (const [width, height] of [[390, 844], [1440, 900]] as const) {
  test.describe(`${width}x${height}`, () => {
    test.use({ viewport: { width, height }, hasTouch: width < 600, isMobile: width < 600 });
    test("[TC-PDMCP-194] the states fit, light and dark, in both languages", async ({ page }) => {
      for (const [name, list] of Object.entries(STATES)) {
        for (const lang of ["en", "ko"] as const) {
          for (const dark of ["", "&dark"]) {
            await page.unrouteAll();
            const card = await open(page, list, `&lang=${lang}${dark}`);
            await expect(card.getByTestId("key-permission-held")).toHaveCount(list.keys.flatMap(({ permissions }) => permissions).length);
            await sits(card);
            if (width < 600) {
              for (const button of await card.getByRole("button").all()) {
                if (await button.getAttribute("role") === "checkbox" || (await button.getAttribute("data-testid")) === "info-hint") continue;
                expect((await button.boundingBox())!.height, `${name}: ${await button.textContent()}`).toBeGreaterThanOrEqual(43.5);
              }
              for (const row of await card.locator("fieldset label").all()) expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
            }
            if (process.env.SHOTS) {
              const shot = `${process.env.SHOTS}/${name}-${width}-${lang}${dark ? "-dark" : ""}`;
              // Only what a person can scroll: scrolling into view also moves the window's clipped boxes.
              await card.evaluate((element) => {
                let box = element.parentElement;
                while (box && !/auto|scroll/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
                if (box) box.scrollTop += element.getBoundingClientRect().top - box.getBoundingClientRect().top;
              });
              await page.screenshot({ path: `${shot}.png` });
              if (await card.getByTestId("key-permissions-give").count()) {
                await card.getByTestId("key-permissions-give").scrollIntoViewIfNeeded();
                await page.screenshot({ path: `${shot}-form.png` });
              }
            }
          }
        }
      }
    });
  });
}

test("[TC-PDMCP-194] each state says what it is: ended ones, a key too low for some, and who may give", async ({ page }) => {
  const { keyPermissions: copy } = WORDS.en;
  let card = await open(page, STATES.expired);
  const rows = card.getByTestId("key-permission-held");
  await expect(rows.nth(0)).toContainText(copy.ended);
  await expect(rows.nth(1)).not.toContainText(copy.ended);

  card = await open(page, STATES["tier-low"]);
  for (const { name, tier } of PERMISSIONS) {
    const row = card.getByTestId(`key-permission-${name}`);
    await expect(row).toContainText(copy.risk[name]);
    await expect(row.getByRole("checkbox")).toBeEnabled({ enabled: tier === "write" });
    await expect(row.getByTestId("key-permission-needs")).toHaveCount(tier === "write" ? 0 : 1);
  }
  await expect(card.getByTestId("key-permission-needs").first()).toHaveText(copy.needs.replace("{tier}", TIERS.en.admin));

  card = await open(page, STATES["not-admin"]);
  await expect(card.getByTestId("key-permissions-not-admin")).toHaveText(copy.notAdmin);
  await expect(card.getByTestId("key-permissions-form")).toHaveCount(0);
  await expect(card.getByRole("button", { name: copy.takeBack })).toHaveCount(1);

  card = await open(page, answer([], { enabled: false }));
  await expect(card.getByTestId("key-permissions-off")).toHaveText(copy.keysOff);
  card = await open(page, answer([]));
  await expect(card.getByTestId("key-permissions-no-key")).toHaveText(copy.noKey);
});

test("[TC-PDMCP-205] offers only what the server lists as open", async ({ page }) => {
  let card = await open(page, answer([key("k1", "deploy", "admin")], { permissions: PERMISSIONS.filter(({ name }) => name !== "hosts:credentials") }));
  await expect(card.getByTestId("key-permissions-form").getByRole("checkbox")).toHaveCount(8);
  card = await open(page, STATES.today);
  await expect(card.getByTestId("key-permissions-form").getByRole("checkbox")).toHaveCount(9);
  await expect(card.getByTestId("key-permission-runs:override")).toContainText(WORDS.en.keyPermissions.name["runs:override"]);
});

test("[TC-PDMCP-475] says of host credentials that somebody with the key can take them all, and that they have to be changed after a leak", async ({ page }) => {
  for (const said of [/get every credential/, /change the credentials themselves/]) expect(WORDS.en.keyPermissions.risk["hosts:credentials"]).toMatch(said);
  for (const lang of ["en", "ko"] as const) {
    await page.unrouteAll();
    const card = await open(page, STATES.today, `&lang=${lang}`);
    await expect(card.getByTestId("key-permission-hosts:credentials")).toContainText(WORDS[lang].keyPermissions.risk["hosts:credentials"]);
  }
});

test("[TC-PDMCP-194] gives what is ticked to the chosen key for the chosen time, and takes one back after asking", async ({ page }) => {
  const { keyPermissions: copy } = WORDS.en;
  let keys = [key("k1", "deploy", "admin"), key("k2", "reader", "write")];
  const sent: unknown[] = [];
  await serve(page);
  await page.route(`**/api${AT}*`, (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: answer(keys) });
    sent.push(route.request().postDataJSON());
    keys = [keys[0]!, key("k2", "reader", "write", [held("p1", "runs:override", 30)])];
    return route.fulfill({ status: 201, json: { permissions: keys[1]!.permissions } });
  });
  let refuse = true;
  await page.route(`**/api${AT}/p1`, (route) => {
    sent.push(route.request().method());
    if (refuse) return route.fulfill({ status: 404, json: { error: { code: "KEY_PERMISSION_NOT_FOUND", message: "" } } });
    keys = [keys[0]!, key("k2", "reader", "write")];
    return route.fulfill({ json: { id: "p1" } });
  });
  await page.goto("/?part=settings&tab=access");
  const card = page.getByTestId("key-permissions");
  const give = card.getByTestId("key-permissions-give");
  await expect(give).toBeDisabled();
  await card.getByTestId("key-permission-hosts:credentials").getByRole("checkbox").click();
  await card.getByTestId("key-permission-runs:override").getByRole("checkbox").click();
  // The other key cannot have the first of the two: what is sent is only what it can have.
  await card.getByTestId("key-permissions-key").click();
  await page.getByRole("option", { name: "reader" }).click();
  await card.getByTestId("key-permissions-days").click();
  await page.getByRole("option", { name: "30 days" }).click();
  await give.click();
  await expect(card.getByTestId("key-permission-held")).toHaveCount(1);
  expect(sent).toEqual([{ keyId: "k2", permissions: ["runs:override"], days: 30 }]);

  const takeBack = async (): Promise<void> => {
    await card.getByTestId("key-permission-held").getByRole("button").click();
    await page.getByTestId("key-permission-take-back-confirm").click();
    await expect(page.getByTestId("key-permission-take-back")).toHaveCount(0);
  };
  await takeBack();
  await expect(page.getByText(copy.errors.KEY_PERMISSION_NOT_FOUND!)).toBeVisible();
  refuse = false;
  await takeBack();
  await expect(card.getByTestId("key-permission-held")).toHaveCount(0);
  expect(sent.slice(1)).toEqual(["DELETE", "DELETE"]);
});

test("[TC-PDMCP-194] a failed read says so and can be tried again; a server without the feature draws nothing", async ({ page }) => {
  await serve(page);
  let code = "INTERNAL_ERROR";
  let asked = 0;
  await page.route(`**/api${AT}`, (route) => { asked += 1; return route.fulfill({ status: code === "INTERNAL_ERROR" ? 500 : 404, json: { error: { code, message: "" } } }); });
  await page.goto("/?part=settings&tab=access");
  const card = page.getByTestId("key-permissions");
  await expect(card.getByRole("alert")).toHaveText(WORDS.en.keyPermissions.unread);
  code = "KEY_PERMISSIONS_UNAVAILABLE";
  const before = asked;
  await card.getByRole("button", { name: "Try again" }).click();
  await expect.poll(() => asked).toBeGreaterThan(before);
  await expect(card).toHaveCount(0);
});

test("[TC-PDMCP-194] taking back the permission for credentials says what does not come back", async ({ page }) => {
  const card = await open(page, STATES.expired);
  await card.getByTestId("key-permission-held").first().getByRole("button").click();
  await expect(page.getByTestId("key-permission-take-back")).toContainText(WORDS.en.keyPermissions.confirm.leaked);
  if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/take-back.png` });
});

for (const [width, height] of [[390, 844], [1440, 900]] as const) {
  test.describe(`${width}x${height}`, () => {
    test.use({ viewport: { width, height }, hasTouch: width < 600, isMobile: width < 600 });
    test("[TC-PDMCP-502] says of approving sign-ups what it allows, the worst case and what stays, when it is given and taken back", async ({ page }) => {
      for (const lang of ["en", "ko"] as const) {
        const { keyPermissions: copy } = WORDS[lang];
        await page.unrouteAll();
        const card = await open(page, answer([key("k1", "deploy", "admin", [held("u1", "users:approve", 6)])]), `&lang=${lang}`);
        const row = card.getByTestId("key-permission-users:approve");
        await expect(row).toContainText(copy.name["users:approve"]);
        await expect(row).toContainText(copy.risk["users:approve"]);
        await sits(card);
        if (process.env.SHOTS) {
          await row.scrollIntoViewIfNeeded();
          await page.screenshot({ path: `${process.env.SHOTS}/approve-${width}-${lang}.png` });
        }
        await card.getByTestId("key-permission-held").getByRole("button").click();
        await expect(page.getByTestId("key-permission-stays")).toHaveText(copy.confirm.stays["users:approve"]!);
        if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/approve-take-back-${width}-${lang}.png` });
      }
    });
  });
}

test("[TC-PDMCP-503] says of teams what the worst is, where it works, and what stays after the permission ends", async ({ page }) => {
  for (const said of [/anybody of the organization/, /with a shell/, /stay after the permission ends/, /made in the organization/]) expect(WORDS.en.keyPermissions.risk["teams:manage"]).toMatch(said);
  for (const lang of ["en", "ko"] as const) {
    await page.unrouteAll();
    const card = await open(page, answer([key("k1", "deploy", "admin", [held("g1", "teams:manage", 6)])]), `&lang=${lang}`);
    await expect(card.getByTestId("key-permission-teams:manage")).toContainText(WORDS[lang].keyPermissions.risk["teams:manage"]);
    await card.getByTestId("key-permission-held").getByRole("button").click();
    const asking = page.getByTestId("key-permission-take-back");
    await expect(asking).toContainText(WORDS[lang].keyPermissions.confirm.stays["teams:manage"]!);
    await expect(asking).not.toContainText(WORDS[lang].keyPermissions.confirm.leaked);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/take-back-teams-${lang}.png` });
  }
});

test("[TC-PDMCP-513] says of invitations what who accepts can do, where it works, and what stays after the permission ends", async ({ page }) => {
  for (const said of [/anybody who has an approved account on this server/, /type commands on every host/, /people who joined stay/, /made in the organization/]) expect(WORDS.en.keyPermissions.risk["organizations:invite"]).toMatch(said);
  for (const [lang, width, height] of [["en", 1440, 900], ["ko", 390, 844]] as const) {
    await page.unrouteAll();
    await page.setViewportSize({ width, height });
    const card = await open(page, answer([key("k1", "deploy", "admin", [held("g1", "organizations:invite", 6)])]), `&lang=${lang}`);
    const row = card.getByTestId("key-permission-organizations:invite");
    await expect(row).toContainText(WORDS[lang].keyPermissions.name["organizations:invite"]);
    await expect(row).toContainText(WORDS[lang].keyPermissions.risk["organizations:invite"]);
    await sits(card);
    await row.scrollIntoViewIfNeeded();
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/invite-${lang}-${width}.png` });
    await card.getByTestId("key-permission-held").getByRole("button").click();
    const asking = page.getByTestId("key-permission-take-back");
    await expect(asking).toContainText(WORDS[lang].keyPermissions.confirm.stays["organizations:invite"]!);
    await expect(asking).not.toContainText(WORDS[lang].keyPermissions.confirm.stays["teams:manage"]!);
    if (process.env.SHOTS) await page.screenshot({ path: `${process.env.SHOTS}/take-back-invite-${lang}-${width}.png` });
  }
});
