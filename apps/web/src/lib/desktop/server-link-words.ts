import type { ServerLinkStatus } from "#lib/desktop.js";

export interface ServerLinkWords {
  connected: string; installed: string; notInstalled: string; preparing: string; notShared: string; off: string; signedOut: string; reachable: string; notTold: string; blocked: string;
  failed: string; reasons: Record<string, string>;
}

/** The status line's one sentence, and whether it asks the person to act. `notShared`: this computer may not be a host of the workspace. */
export function serverLinkLine(status: ServerLinkStatus, words: ServerLinkWords, notShared = false): { text: string; tone: "plain" | "danger" } {
  switch (status.phase) {
    case "connected": return { text: words.connected, tone: "plain" };
    case "installed": return { text: words.installed, tone: "plain" };
    case "not-installed": return { text: words.notInstalled, tone: "plain" };
    case "preparing": return { text: notShared ? words.notShared : words.preparing, tone: "plain" };
    case "off": return { text: status.serverNotTold ? words.notTold : words.off, tone: "plain" };
    case "signed-out": return { text: status.serverNotTold ? words.notTold : words.signedOut, tone: "plain" };
    case "reachable": return { text: words.reachable, tone: "plain" };
    case "blocked": return { text: words.blocked, tone: "danger" };
    case "error": {
      const reason = words.reasons[status.code ?? ""] ?? words.reasons.DESKTOP_LINK_INSTALL_FAILED ?? "";
      return { text: words.failed.replace("{reason}", reason), tone: "danger" };
    }
  }
}
