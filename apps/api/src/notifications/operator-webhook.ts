import type { AddressResolver } from "../http-connections/http-egress";
import { isHttpUrl } from "../notify/notifier-config";
import { NotifyChannelError, webhookChannel, type NotifyChannel } from "../notify/notifier";
import { fetchOutside, type Connect } from "./target-egress";

/**
 * The webhook of the operator alerts, held to the rule of a notification target (`target-egress.ts`): it sends to
 * no address inside the network unless NOTIFY_PRIVATE_HOSTS lists the host, and follows no redirect, which would
 * lead past that check. It connects to the address it checked. That is looked at when something is sent, not when it is saved: the settings page
 * shows the reason beside the result of a test, and shows none when saving fails.
 *
 * ⚠ THIS CAN GO WHEN PODOKIT DOES IT (`webhookChannel` in `notify/notifier.ts`, a managed file). The body is the
 * one that sends; a test compares the two. The tests stay.
 */
export function operatorWebhook(env: NodeJS.ProcessEnv = process.env, resolve?: AddressResolver, connect?: Connect): NotifyChannel {
  return {
    ...webhookChannel,
    send: async (notification, signal, config) => {
      const { url } = config.webhook;
      if (!isHttpUrl(url)) throw new NotifyChannelError("invalid webhook URL");
      const response = await fetchOutside(env, resolve, connect)(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: notification.title,
          message: notification.message,
          url: notification.url ?? null,
          priority: notification.priority,
          ...(notification.truncated ? { truncated: true } : {}),
        }),
        signal,
        redirect: "manual",
      });
      if (response.status >= 300 && response.status < 400) {
        throw new NotifyChannelError(`HTTP ${response.status}: a redirect is not followed; enter the address it leads to`);
      }
      if (!response.ok) throw new NotifyChannelError(`HTTP ${response.status}`);
    },
  };
}
