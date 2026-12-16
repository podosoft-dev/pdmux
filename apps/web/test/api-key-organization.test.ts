import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { catalogOrder, mergeCatalog } from "../src/lib/i18n/messages";

const CATALOGS = new URL("../src/lib/i18n/catalogs/", import.meta.url).pathname;
const MODULES = ["admin-dashboard", "app"];

/** One locale's words as the page gets them: the modules' catalogues first, the app's last. */
function apiKeyWords(code: string): Record<string, string> {
  const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));
  const merged = catalogOrder(MODULES.map((name) => `${CATALOGS}${name}/${code}.json`))
    .reduce((catalog, path) => mergeCatalog(catalog, read(path)), {});
  return merged.apiKeys as unknown as Record<string, string>;
}

describe("[TC-PDWEB-478] a key made outside an organization", () => {
  it("is listed as working on the person's own hosts, not as working anywhere", () => {
    expect(apiKeyWords("en").anyOrganization).toBe("None (your own hosts)");
    // The app's own words win over the module's in every language.
    const inApp = JSON.parse(readFileSync(`${CATALOGS}app/ko.json`, "utf8")).apiKeys.anyOrganization;
    expect(inApp).toBeTruthy();
    expect(apiKeyWords("ko").anyOrganization).toBe(inApp);
  });

  it("is what the key list says when a key has no organization", () => {
    const page = readFileSync(new URL("../src/lib/components/account-page.svelte", import.meta.url), "utf8");
    expect(page).toContain("id === null ? i18n.t.apiKeys.anyOrganization");
    expect(page).toContain("{keyOrganizationLabel(k.organizationId)}");
  });
});
