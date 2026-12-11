import type { NotifyChannelBrief } from "@pdmux/mcp";

import type { ServiceRegistry } from "../core/services";
import { NOTIFY_SERVICE } from "../notify/notifier.module";
import { TARGET_CHANNELS } from "../notify/notify-channels";
import type { FleetNotifyTools } from "./fleet-gateway";

/**
 * The notifier as the MCP admin tools reach it: the service the admin routes call, and each
 * channel's settings with the secret ones marked.
 *
 * ⚠ SERVER ONLY. The desktop build swaps this file for `desktop/profile/excluded-modules.ts`
 * (tools/desktop-build-profile.mjs), as it swaps the notifier itself: the channels bring the
 * mailer, and the desktop shell has nobody to notify. That is why the gateway takes the
 * channels from here and never imports them.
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
