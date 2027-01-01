import { describe, expect, it } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import { serverLinkLine } from "../src/lib/desktop/server-link-words.js";
import type { ServerLinkPhase } from "../src/lib/desktop.js";

const phases: ServerLinkPhase[] = ["off", "signed-out", "reachable", "preparing", "connected", "installed", "not-installed", "blocked", "error"];
const codes = ["DESKTOP_LINK_UNSUPPORTED", "DESKTOP_LINK_SERVER_UNREACHABLE", "DESKTOP_LINK_SESSION_EXPIRED", "DESKTOP_LINK_REFUSED", "DESKTOP_LINK_INSTALL_FAILED", "DESKTOP_LINK_LOCAL_AGENT", "DESKTOP_LINK_PLATFORM"];

describe("server link status line", () => {
  it("[TC-PDDESKTOP-054] says one filled sentence per state in both languages, and asks to act only when blocked or failed", () => {
    for (const words of [en.desktop.serverLink, ko.desktop.serverLink]) {
      for (const phase of phases) {
        const line = serverLinkLine({ enabled: true, phase, code: "DESKTOP_LINK_SERVER_UNREACHABLE" }, words);
        expect(line.text.length).toBeGreaterThan(0);
        expect(line.text).not.toContain("{");
        expect(line.tone).toBe(phase === "blocked" || phase === "error" ? "danger" : "plain");
      }
      for (const code of codes) expect(serverLinkLine({ enabled: true, phase: "error", code }, words).text).toContain(words.reasons[code as keyof typeof words.reasons]);
      expect(serverLinkLine({ enabled: true, phase: "signed-out", serverNotTold: true }, words).text).toBe(words.notTold);
      expect(serverLinkLine({ enabled: false, phase: "off", serverNotTold: true }, words).text).toBe(words.notTold);
      // [TC-PDDESKTOP-097] Nothing is being set up for a computer that may not be a host of the workspace.
      expect(serverLinkLine({ enabled: true, phase: "preparing" }, words, true).text).toBe(words.notShared);
      expect(serverLinkLine({ enabled: true, phase: "connected" }, words, true).text).toBe(words.connected);
      expect(serverLinkLine({ enabled: true, phase: "reachable" }, words).text).toBe(words.reachable);
      expect(serverLinkLine({ enabled: true, phase: "error", code: "SOMETHING_NEW" }, words).text).toContain(words.reasons.DESKTOP_LINK_INSTALL_FAILED);
    }
  });
});
