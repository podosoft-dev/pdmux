import { describe, expect, it } from "vitest";
import type { TerminalSlot } from "@pdmux/core";
import ko from "#lib/i18n/catalogs/app/ko.json";
import { phonePaneTitle } from "./phone-title.js";

const shared: TerminalSlot = { id: "s1", hostId: "h-shared", kind: "attach", session: "walk-op", backend: "native", sessionId: "00000000-0000-4000-8000-0000000000b1" };
const names = (id: string): string => (id === "h-shared" ? "walk-agent" : id);

describe("[TC-PDTEAM-182] the phone's top bar names the pane it shows", () => {
  it("a pane on a host the host list does not hold (a session shared on its own) is named, not 'no terminal'", () => {
    expect(phonePaneTitle(null, shared, names, "shell")).toEqual({ name: "walk-op", host: "walk-agent" });
  });

  it("its display name first, and a temporary shell by the shell word", () => {
    expect(phonePaneTitle(null, { ...shared, label: "deploy" }, names, "shell")).toEqual({ name: "deploy", host: "walk-agent" });
    expect(phonePaneTitle(null, { id: "s2", hostId: "h-shared", kind: "shell", session: null }, names, ko.pdmux.pane.shell)).toEqual({ name: ko.pdmux.pane.shell, host: "walk-agent" });
  });

  it("nothing in its place when the session list names the pane, or when no pane is shown", () => {
    expect(phonePaneTitle({ name: "walk-op", hostName: "walk-agent" }, shared, names, "shell")).toBeNull();
    expect(phonePaneTitle(null, null, names, "shell")).toBeNull();
    expect(phonePaneTitle(null, undefined, names, "shell")).toBeNull();
  });
});
