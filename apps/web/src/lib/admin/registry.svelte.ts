import type { LucideIcon } from "@lucide/svelte";
import ToggleRightIcon from "@lucide/svelte/icons/toggle-right";
import ZapIcon from "@lucide/svelte/icons/zap";
import type { Component } from "svelte";
import AppFlagsSettings from "#lib/components/settings/app-flags-settings.svelte";
import type { Messages } from "#lib/i18n/messages.js";
import NotifyEvents from "#lib/notifications/notify-events.svelte";
import { APP_FLAG_SETTINGS } from "./app-flags";
// Modules import their nav-entry icons here.
// podokit:begin:admin-nav-imports
import BellIcon from "@lucide/svelte/icons/bell";
import NotifierSettings from "#lib/components/settings/notifier-settings.svelte";
import NotifyTelegramLink from "#lib/components/settings/notify-telegram-link.svelte";
// podokit:end:admin-nav-imports

// Module-driven admin menu registry. Modules append their sidebar nav entries and
// settings tabs at the markers below via `podo add` injection, so the admin menu
// grows and shrinks with the installed module set — no edits to admin-sidebar or
// the settings page. Empty until a module registers.

/** A sidebar nav entry contributed by a module: a link, a label resolved from the
 *  current locale (from the module's own i18n block), and an icon. */
export type AdminNavEntry = {
  href: string;
  label: (t: Messages) => string;
  icon: Component;
  adminOnly?: boolean;
};

/** A settings tab contributed by a module: a tab value, a label resolved from the
 *  current locale, an optional icon shown before the label, and the panel component. */
export type AdminSettingsSection = {
  value: string;
  label: (t: Messages) => string;
  icon?: LucideIcon;
  component: Component;
};

/** A section a module adds to the signed-in person's account page (not the admin
 *  Settings page): a nav key, a label resolved from the current locale, an optional
 *  icon shown before the label, and the panel component. */
export type AccountSection = {
  value: string;
  label: (t: Messages) => string;
  icon?: LucideIcon;
  component: Component;
};

/** A switch on the Settings page's Application tab for one of the API's
 *  application flags; see the app-owned app-flags.ts. */
export type AppFlagSetting = {
  /** The key in APP_FLAG_DEFAULTS (apps/api/src/settings/app-flags.ts). */
  flag: string;
  label: (t: Messages) => string;
  description?: (t: Messages) => string;
};

export const moduleNavEntries: AdminNavEntry[] = [
  // podokit:begin:admin-nav-entries
  // podokit:end:admin-nav-entries
];

export const moduleSettingsSections: AdminSettingsSection[] = [
  // podokit:begin:admin-settings
    { value: "notifications", label: (t) => t.settings.notifier.tab, icon: BellIcon, component: NotifierSettings },
  // podokit:end:admin-settings
  // pdmux's event list for the notifier's rules, beside the Notifications tab.
  { value: "notify-events", label: (t: Messages) => t.notifyEvents.tab, icon: ZapIcon, component: NotifyEvents },
  // The application's flags, after every module tab, when app-flags.ts lists any.
  ...(APP_FLAG_SETTINGS.length > 0
    ? [{ value: "application", label: (t: Messages) => t.settings.appFlags.tab, icon: ToggleRightIcon, component: AppFlagsSettings }]
    : []),
];

export const moduleAccountSections: AccountSection[] = [
  // podokit:begin:account-sections
    { value: "notifications", label: (t) => t.account.nav.notifications, icon: BellIcon, component: NotifyTelegramLink },
  // podokit:end:account-sections
];
