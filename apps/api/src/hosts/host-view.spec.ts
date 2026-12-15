import { describe, expect, it } from "bun:test";

import { hostViewForBrowser } from "./host-view";

describe("[TC-PDAUTO-096] a host view for a browser leaves the transcript path out unless the caller says the viewer reads host paths", () => {
  const transcript = "/home/dev/.claude/projects/-work/3f1c 🦀.jsonl";
  // A view as a route hands it over: the activity is read as unknown, so `toEqual` takes either shape.
  const view = (): { id: string; sessions: Array<{ name: string; activity: { conversation: unknown } & Record<string, unknown> }> } => ({
    id: "h1",
    sessions: [{ name: "work", activity: { state: "idle", source: "hook", conversation: { id: "3f1c", transcript } } }],
  });

  it("drops it when no option is given, and when the viewer reads no host paths", () => {
    for (const shown of [hostViewForBrowser(view()), hostViewForBrowser(view(), {}), hostViewForBrowser(view(), { hostPaths: false })]) {
      expect(shown.sessions[0]?.activity.conversation).toEqual({ id: "3f1c" });
    }
  });

  it("keeps it for a viewer who reads host paths, and never changes the view it was handed", () => {
    const original = view();
    expect(hostViewForBrowser(original, { hostPaths: true }).sessions[0]?.activity.conversation).toEqual({ id: "3f1c", transcript });
    hostViewForBrowser(original);
    expect(original.sessions[0]?.activity.conversation).toEqual({ id: "3f1c", transcript });
  });
});
