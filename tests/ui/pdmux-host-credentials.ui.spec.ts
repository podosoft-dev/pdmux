import type { Page } from "@playwright/test";
import { test, expect } from "../helpers/pdmux-test";
import { ready } from "../helpers/pdmux-hydration";
import { text } from "../helpers/catalogue";

/**
 * A host credential from the settings window, against the real API: added for a tag, warned of where the tag is put on
 * another host, changed without its value coming back, and withdrawn. The hosts are rows without an agent, so
 * nothing leaves the server.
 */
const say = (key: string, values: Record<string, string | number> = {}): string => text("en", `hostCredentials.${key}`, values);

test("[TC-PDWEB-587] [TC-PDWEB-588] [TC-PDWEB-589] [TC-PDWEB-590] a credential is added for a tag, warned of at the tag, changed and withdrawn", async ({ page, request }) => {
  const stamp = Date.now().toString(36);
  const [tag, name, secret] = [`cred-${stamp}`, `gh-${stamp}`, `ghp_e2e-${stamp}-never-shown`];
  const hosts: { id: string; label: string }[] = [];
  const answers: string[] = [];
  page.on("response", (response) => {
    if (response.url().includes("/api/") || response.request().resourceType() === "document") void response.text().then((body) => answers.push(body), () => undefined);
  });
  const list = async (): Promise<{ credentials: { id: string; name: string }[] }> => (await (await request.get("/api/host-credentials")).json()) as never;
  try {
    for (const [index, tags] of [[tag], []].entries()) {
      const made = await request.post("/api/hosts", { data: { label: `e2e-credential-${index}-${stamp}`, tags } });
      expect(made.ok(), await made.text()).toBe(true);
      hosts.push((await made.json()) as { id: string; label: string });
    }
    const [tagged, plain] = hosts as [{ id: string; label: string }, { id: string; label: string }];

    await ready(page, "/hosts?preferences=hostCredentials");
    await page.getByTestId("host-credential-add").click();
    await page.locator("#host-credential-name").fill(name);
    await page.locator("#host-credential-env").fill("E2E_TOKEN");
    await page.locator("#host-credential-value").fill(secret);
    await page.getByTestId("host-credential-target").click();
    await page.getByRole("option", { name: tag, exact: true }).click();
    // Which host gets it is the server's own answer.
    await expect(page.getByTestId("host-credential-reach")).toContainText(tagged.label);
    await expect(page.getByTestId("host-credential-readers")).toContainText(say("form.readersBody"));
    await page.getByTestId("host-credential-save").click();
    const row = page.getByTestId(`host-credential-${name}`);
    await expect(row.getByTestId("host-credential-summary")).toContainText(say("states.waiting"));

    await ready(page, "/hosts?preferences=hostCredentials");
    await row.getByRole("button").first().click();
    await expect(page.getByTestId(`host-credential-on-${tagged.label}`)).toContainText(say("states.waiting"));
    await row.getByTestId("host-credential-change").click();
    await expect(page.locator("#host-credential-value")).toHaveValue("");
    await page.getByTestId("host-credential-target").click();
    await page.getByRole("option", { name: plain.label, exact: true }).click();
    await expect(page.getByTestId("host-credential-reach")).toContainText(plain.label);
    await page.getByTestId("host-credential-save").click();
    await expect(row.getByTestId("host-credential-targets")).toContainText(plain.label);
    // Back to the tag alone, so that the other host gets nothing until it has the tag.
    const { id } = (await list()).credentials.find((one) => one.name === name)!;
    expect((await request.put(`/api/host-credentials/${id}`, { data: { targets: [{ tag }] } })).ok()).toBe(true);

    await editTags(page, plain.label, tag);
    await expect(page.getByTestId("tag-grant-note")).toContainText(name);
    await page.getByTestId("host-save").click();
    await expect(page.getByTestId("host-form")).toHaveCount(0);
    await expect.poll(async () => JSON.stringify(await list())).toContain(plain.id);

    await ready(page, "/hosts?preferences=hostCredentials");
    await row.getByRole("button").first().click();
    await row.getByTestId("host-credential-revoke").click();
    await expect(page.getByTestId("host-credential-remove-what")).toContainText(say("remove.nowhere"));
    await page.getByTestId("host-credential-remove-confirm").click();
    await expect(row).toHaveCount(0);
    expect((await list()).credentials.some((one) => one.name === name)).toBe(false);

    expect(answers.length).toBeGreaterThan(5);
    expect(answers.filter((body) => body.includes(secret))).toEqual([]);
    expect(await page.content()).not.toContain(secret);
  } finally {
    for (const one of (await list()).credentials ?? []) if (one.name === name) await request.delete(`/api/host-credentials/${one.id}`);
    for (const { id } of hosts) await request.delete(`/api/hosts/${id}`);
  }
});

async function editTags(page: Page, label: string, tags: string): Promise<void> {
  await ready(page, "/hosts");
  await page.getByTestId(`host-menu-${label}`).click();
  await page.getByTestId(`host-edit-${label}`).click();
  await page.locator("#host-tags").fill(tags);
}
