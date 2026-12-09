import type { NotifyActionHandler, NotifyOutcome, NotifyRequest } from "../../notify/notify-service";

// The desktop build resolves PodoKit's notify service here. The real one reaches the
// channels and the mailer, which the desktop app does not ship, and the desktop app has
// no targets and nobody to page: pdmux code calls these only on the server.
export async function notify(_request: NotifyRequest): Promise<NotifyOutcome> {
  return { deliveryIds: [], throttled: 0 };
}

export function notifyLinkOrigin(): string {
  return "";
}

export function setNotifyActionHandler(_name: string, _handler: NotifyActionHandler | null): void {}
