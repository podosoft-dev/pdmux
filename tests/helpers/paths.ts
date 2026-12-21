import type { Locator, Page } from "@playwright/test";
import { appPaths } from "./app-paths";

/**
 * The application screens managed specs visit. The defaults describe the
 * generated pages; `app-paths.ts`, which the application owns, overrides any
 * of them, so a managed spec never needs editing for an app's own screens.
 */
export interface AppPaths {
  /** The first screen a visitor opens. */
  home: string;
  /** Visible once the first screen has rendered. */
  homeReady: (page: Page) => Locator;
  /** Public pages search engines may index: they carry no `X-Robots-Tag`. */
  indexable: string[];
  /** A public page that renders the managed `SiteFooter`, or null when none does. */
  footer: string | null;
  /**
   * A page that renders the managed `LanguageSwitch`, `ThemeToggle`, and
   * `AccountMenu` for a signed-in user, or null when none does.
   */
  accountMenu: string | null;
  /**
   * A page that renders the managed `ThemeToggle` for the signed-in
   * administrator, or null when none does. Defaults to `accountMenu`, and to
   * the admin console, whose header renders the toggle, when that is null.
   */
  themeToggle: string | null;
  /**
   * Whether an API key may call the auth router (`/api/auth/*`) beyond
   * `/get-session`: list organizations, read one, and the like. True by
   * default. An application that closes the router to keys, so that a key
   * cannot touch organizations, passwords, or sessions there, sets this to
   * false: its key specs then check that those calls are refused with
   * `API_KEY_FORBIDDEN` instead of checking what they return.
   */
  authRouterOpenToKeys: boolean;
  /**
   * By default a write key can add a member within its organization.
   * If the account routes require a signed-in person instead, give the
   * expected rejection reasons here. Use undefined for an omitted reason.
   * The specs also check that the owner can make the same request.
   */
  memberAddDenials: { organization: string | undefined; team: string | undefined } | null;
}

const defaults: Omit<AppPaths, "themeToggle"> = {
  authRouterOpenToKeys: true,
  memberAddDenials: null,
  home: "/",
  homeReady: (page) => page.getByRole("heading", { level: 1 }),
  indexable: ["/"],
  footer: "/login",
  accountMenu: "/",
};

const merged = { ...defaults, ...appPaths };

export const paths: AppPaths = {
  ...merged,
  themeToggle: appPaths.themeToggle === undefined ? (merged.accountMenu ?? "/admin") : appPaths.themeToggle,
};
