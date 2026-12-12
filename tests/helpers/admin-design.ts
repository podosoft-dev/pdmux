import type { Page } from "@playwright/test";

/**
 * Whether the open admin page has been brought up to the shared design (it
 * draws the managed page header). The admin pages are app-owned, so `podo
 * update` does not rewrite them: an app that updated PodoKit but has not ported
 * a page yet still runs these specs against the older markup. Specs check the
 * new markup on a ported page and the older one otherwise; docs/DESIGN.md
 * ("Adopting these rules in an existing app") says how to port a page.
 */
export async function usesSharedDesign(page: Page): Promise<boolean> {
  return (await page.locator('[data-slot="page-header"]').count()) > 0;
}

export const NOT_PORTED =
  "this owned admin page predates the shared design (no page header); port it with podo diff, see docs/DESIGN.md";
