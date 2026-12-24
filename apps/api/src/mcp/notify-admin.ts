import type { NotifyChannelBrief } from "@pdmux/mcp";

import { ADMIN_SESSIONS, ADMIN_USERS, SITE_SETTINGS } from "../admin.module";
import { AUTH_CONFIG } from "../auth/auth.module";
import type { ServiceRegistry } from "../core/services";
import { NOTIFIER_SETTINGS, NOTIFY_SERVICE } from "../notify/notifier.module";
import { notifyOperators } from "../notify/notifier";
import { TARGET_CHANNELS } from "../notify/notify-channels";
import type { FleetNotifyTools } from "./fleet-gateway";
import type { FleetNotifierTools, FleetServerAdminTools } from "./server-admin-tools";

/**
 * The notifier as the MCP admin tools reach it: the service the admin routes call, and each
 * channel's settings with the secret ones marked. And the services of the other admin routes,
 * for the server administration tools.
 *
 * ⚠ SERVER ONLY. The desktop build swaps this file for `desktop/profile/excluded-modules.ts`
 * (tools/desktop-build-profile.mjs), as it swaps the notifier itself: the channels bring the
 * mailer, and the desktop shell has nobody to notify. That is why the gateway takes the
 * channels from here and never imports them. The desktop build also swaps the admin and auth
 * modules, so their service keys are imported here and nowhere else in the MCP code.
 */
export function notifyAdminTools(services: ServiceRegistry): FleetNotifyTools | null {
  const service = services.tryResolve(NOTIFY_SERVICE);
  return service ? { service, channels: notifyChannelBriefs() } : null;
}

/** Each channel and its settings, as the admin Settings page lists them. */
export function notifyChannelBriefs(): NotifyChannelBrief[] {
  return Object.entries(TARGET_CHANNELS).map(([type, channel]) => ({
    type,
    fields: channel.fields.map((field) => ({ key: field.key, kind: field.kind, required: field.required, secret: field.kind === "secret" })),
  }));
}

/** The services the admin routes call; `own` are the ones the caller already holds. */
export function serverAdminTools(services: ServiceRegistry, own: Pick<FleetServerAdminTools, "audit" | "agentAuthFailures">): FleetServerAdminTools | null {
  const users = services.tryResolve(ADMIN_USERS);
  const sessions = services.tryResolve(ADMIN_SESSIONS);
  const site = services.tryResolve(SITE_SETTINGS);
  const authConfig = services.tryResolve(AUTH_CONFIG);
  if (!users || !sessions || !site || !authConfig) return null;
  return { ...own, users, sessions, site, authConfig, notifier: notifierTools(services) };
}

function notifierTools(services: ServiceRegistry): FleetNotifierTools | null {
  const settings = services.tryResolve(NOTIFIER_SETTINGS);
  const service = services.tryResolve(NOTIFY_SERVICE);
  if (!settings || !service) return null;
  return {
    settings,
    service,
    // What `POST /admin/notifier/test` does, with its own words.
    test: () => {
      settings.invalidate();
      return notifyOperators({
        title: "Test notification",
        message: "Operator notifications are working. This is a test sent from the admin Settings page.",
        priority: 0,
      });
    },
  };
}
