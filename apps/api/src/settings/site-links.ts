import { SITE_SETTINGS } from "../admin.module";
import { AppException } from "../common/app-exception";
import type { ServiceRegistry } from "../core/services";
import type { SiteSettingsService } from "../site-settings/site-settings.service";

/** The site settings the public footer shows as links. */
const SITE_LINKS = ["termsUrl", "privacyUrl"] as const;

/**
 * A footer link is a web address or a page of this site. Anything else is refused when it is saved, and one
 * saved before this is read as not set, so no page makes a link of it.
 *
 * The service is changed where it is registered, so the route, the MCP tool and whatever else holds it get the rule.
 *
 * ⚠ THIS CAN GO WHEN PODOKIT DOES IT (`site-settings/site-settings.validation.ts` and the web app's
 * `site-footer.svelte`: managed files). The tests stay.
 */
export function registerSiteLinkRule(services: ServiceRegistry): void {
  // Without the admin console there are no site settings to keep. The desktop build swaps this file
  // (`tools/desktop-build-profile.mjs`), as its site module has no such service.
  const site = services.tryResolve(SITE_SETTINGS);
  if (site) keepLinksSafe(site);
}

export function keepLinksSafe(site: Pick<SiteSettingsService, "getAll" | "setMany">): void {
  const getAll = site.getAll.bind(site);
  const setMany = site.setMany.bind(site);
  site.getAll = async () => {
    const values = await getAll();
    for (const name of SITE_LINKS) if (values[name] && !isSiteLink(values[name])) delete values[name];
    return values;
  };
  site.setMany = async (update) => {
    const refused = SITE_LINKS.filter((name) => update[name] && !isSiteLink(update[name]));
    if (refused.length > 0) {
      throw new AppException("SITE_LINK_INVALID", `${refused.join(", ")} must start with https://, http:// or a single /`, 400, { refused });
    }
    return setMany(update);
  };
}

export function isSiteLink(value: string): boolean {
  // A browser drops some control characters before it reads an address, and would then read another one.
  if (/\p{Cc}/u.test(value)) return false;
  return /^\/(?![/\\])/.test(value) || (/^https?:\/\//i.test(value) && URL.canParse(value));
}
