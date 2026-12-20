import { describe, expect, it } from "bun:test";

import type { Host } from "./host.entity";
import { hostViewForBrowser, toHostView } from "./host-view";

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

describe("[TC-PDAUTO-485] a host view says when its report was made, by the host's own clock", () => {
  it("[TC-PDAUTO-485] the report's time, whatever the server's says, and null before the first one", () => {
    const options = { gitRootCount: 0, heartbeatSec: 5, now: 2_000_000_000_000, connected: true, latestAgentVersion: null };
    const host = (lastHeartbeat: unknown): Host => ({ id: "h1", label: "build-1", lastSeenAt: new Date(options.now), lastHeartbeat }) as unknown as Host;
    expect(toHostView(host({ ts: 1_797_600_000, sessions: [] }), [], options).reportedAt).toBe(1_797_600_000);
    expect(toHostView(host(null), [], options).reportedAt).toBeNull();
  });
});
