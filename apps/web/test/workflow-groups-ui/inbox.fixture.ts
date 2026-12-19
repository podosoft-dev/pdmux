import type { ShellHostRow } from "#lib/dashboard/host-rows.svelte.js";
import type { HostView } from "#lib/dashboard/types.js";

const NAMES = ["checkout-api", "fix-42-coupon-total-negative-after-the-same-coupon-was-used-twice", "docs", "web-cart", "nightly", "search"];

/** A host with `count` sessions whose CLI asks something, the second held by a run, beside one that works and one at a shell; and a host that is away. */
export function waitingRows(count: number, now: number): ShellHostRow[] {
  const session = (name: string, index: number, state: string, agoSeconds: number, run?: string) => ({
    name, backend: "tmux", tmuxId: `$${index}`, attached: 0, windows: 1,
    activity: { state, source: "hook", profile: "claude", since: Math.floor(now / 1000) - agoSeconds },
    ...(run ? { automation: { enabled: true, pending: null, lease: { holderId: "h", expiresAt: new Date(now + 900_000).toISOString(), run: { runId: run, label: "#42", subject: true, tags: [] } } } } : {}),
  });
  const host = (id: string, label: string, online: boolean, sessions: unknown[]): ShellHostRow => {
    const view = { id, label, enabled: true, online, connected: online, lastSeenAt: null, sessions } as unknown as HostView;
    return { view, host: { id, name: label, state: online ? "online" : "offline", update: null } } as unknown as ShellHostRow;
  };
  return [
    host("11111111-1111-4111-8111-111111111111", "build-agent-07.example.test", true, [
      ...Array.from({ length: count }, (_, index) => session(NAMES[index % NAMES.length]!, index + 1, "waiting", 600 + index * 60, index === 1 ? "run-held" : undefined)),
      session("train", 50, "busy", 60),
      session("spare", 51, "shell", 60),
    ]),
    // What an offline host's sessions were doing is its last report: its question is not counted.
    host("22222222-2222-4222-8222-222222222222", "away", false, [session("old", 9, "waiting", 60)]),
  ];
}
