import { describe, expect, it } from "bun:test";
import type { AgentUsage, MuxSession } from "@pdmux/protocol";
import type { NoticeLedger } from "./notice-ledger";
import { noticeText } from "./notice-copy";
import type { ObservedNotice } from "./notice-subject";
import { PdmuxNotices, type PdmuxNotice } from "./pdmux-notices";
import { SessionNotices } from "./session-notices";

const HOST = { id: "h1", label: "build-1" };

function setup(usagePct = 90): { sent: PdmuxNotice[]; notices: SessionNotices; clock: { now: number } } {
  const sent: PdmuxNotice[] = [];
  const clock = { now: Date.parse("2026-12-09T12:00:00Z") };
  const notices = new SessionNotices({ emit: async (notice) => { sent.push(notice); } }, { usagePct, now: () => clock.now });
  return { sent, notices, clock };
}

function session(name: string, tmuxId: string, state?: string, since?: number): MuxSession {
  return {
    name, tmuxId, attached: 0, windows: 1,
    ...(state ? { activity: { state, source: "hook", profile: "claude", program: "claude", ...(since !== undefined ? { since } : {}) } } : {}),
  };
}

const seconds = (ms: number): number => Math.floor(ms / 1000);

describe("[TC-PDNOTIFY-001] a session that waits is announced once per wait", () => {
  it("sends one notice when a session starts waiting and none while it keeps waiting", async () => {
    const { sent, notices, clock } = setup();
    await notices.noteHeartbeat(HOST, [session("w1", "$1", "busy")], []);
    clock.now += 5_000;
    const since = seconds(clock.now);
    await notices.noteHeartbeat(HOST, [session("w1", "$1", "waiting", since)], []);
    clock.now += 5_000;
    await notices.noteHeartbeat(HOST, [session("w1", "$1", "waiting", since)], []);
    expect(sent.map((notice) => notice.event)).toEqual(["session.waiting"]);
    expect(sent[0]).toMatchObject({ title: "w1 on build-1 is waiting for you", path: "/terminals" });
    expect(sent[0]?.severity).toBeUndefined();

    // Answered, then a new question: a new wait, a new notice.
    clock.now += 5_000;
    await notices.noteHeartbeat(HOST, [session("w1", "$1", "busy")], []);
    clock.now += 5_000;
    await notices.noteHeartbeat(HOST, [session("w1", "$1", "waiting", seconds(clock.now))], []);
    expect(sent.map((notice) => notice.event)).toEqual(["session.waiting", "session.waiting"]);
  });

  it("does not page for a wait that began long before this process saw it", async () => {
    const { sent, notices, clock } = setup();
    await notices.noteHeartbeat(HOST, [session("old", "$2", "waiting", seconds(clock.now - 60 * 60_000))], []);
    await notices.noteHeartbeat(HOST, [session("new", "$3", "waiting", seconds(clock.now - 30_000))], []);
    expect(sent.map((notice) => notice.title)).toEqual(["new on build-1 is waiting for you"]);
  });

  it("counts a wait from the first beat that showed it when the agent does not say", async () => {
    const { sent, notices, clock } = setup();
    await notices.noteHeartbeat(HOST, [session("w1", "$1", "waiting")], []);
    clock.now += 5_000;
    await notices.noteHeartbeat(HOST, [session("w1", "$1", "waiting")], []);
    expect(sent).toHaveLength(1);
  });
});

describe("[TC-PDNOTIFY-002] a restarted session and a usage threshold are announced", () => {
  it("announces a session name that comes back under a new engine id, not a first sight", async () => {
    const { sent, notices, clock } = setup();
    await notices.noteHeartbeat(HOST, [session("w1", "$1", "busy")], []);
    clock.now += 5_000;
    await notices.noteHeartbeat(HOST, [], []);
    clock.now += 5_000;
    await notices.noteHeartbeat(HOST, [session("w1", "$7", "busy"), session("w2", "$8")], []);
    expect(sent.map((notice) => [notice.event, notice.title])).toEqual([["session.restarted", "Session w1 restarted on build-1"]]);
  });

  it("announces a usage window once when it crosses the threshold, again after it resets", async () => {
    const { sent, notices, clock } = setup(80);
    const resetsAt = seconds(clock.now + 60 * 60_000);
    const usage = (usedPct: number, reset = resetsAt): AgentUsage[] => [{
      provider: "claude", account: "work", processes: 1, ts: null,
      windows: [{ key: "session", label: "5h", usedPct, remainingPct: null, resetsAt: reset }],
    }];
    await notices.noteHeartbeat(HOST, [], usage(50));
    await notices.noteHeartbeat(HOST, [], usage(85));
    await notices.noteHeartbeat(HOST, [], usage(90));
    expect(sent.map((notice) => notice.event)).toEqual(["usage.threshold"]);
    expect(sent[0]).toMatchObject({ severity: "warning", title: "claude (work) on build-1 has used 85% of its 5h limit" });

    clock.now += 61 * 60_000;
    await notices.noteHeartbeat(HOST, [], usage(100, seconds(clock.now + 5 * 60 * 60_000)));
    expect(sent.map((notice) => notice.severity)).toEqual(["warning", "critical"]);
  });

  it("reads remaining percent too, and sends nothing when the threshold is off", async () => {
    const { sent, notices } = setup(0);
    await notices.noteHeartbeat(HOST, [], [{ provider: "codex", processes: 0, ts: null, windows: [{ key: "weekly", usedPct: null, remainingPct: 1, resetsAt: null }] }]);
    expect(sent).toEqual([]);
    const on = setup(90);
    await on.notices.noteHeartbeat(HOST, [], [{ provider: "codex", processes: 0, ts: null, windows: [{ key: "weekly", usedPct: null, remainingPct: 5, resetsAt: null }] }]);
    expect(on.sent.map((notice) => notice.title)).toEqual(["codex on build-1 has used 95% of its weekly limit"]);
  });
});

/**
 * A restart: a new SessionNotices over the same delivery log. The fake notifier records
 * every key it was handed, as `notify_deliveries` does (`notice-ledger.spec.ts` checks
 * the real table).
 */
function restartable(usagePct = 80) {
  const log = new Set<string>();
  const sent: PdmuxNotice[] = [];
  const clock = { now: Date.parse("2026-12-09T12:00:00Z") };
  const state = { failing: false };
  const ledger: NoticeLedger = {
    recorded: async (key) => {
      if (state.failing) throw new Error("connection refused");
      return log.has(key);
    },
  };
  const start = (): SessionNotices => new SessionNotices(
    { emit: async (notice) => { sent.push(notice); if (notice.dedupeKey) log.add(notice.dedupeKey); } },
    { usagePct, ledger, now: () => clock.now },
  );
  return { sent, clock, state, start };
}

function claudeUsage(usedPct: number, resetsAt: number | null): AgentUsage[] {
  return [{ provider: "claude", account: "work", processes: 1, ts: null, windows: [{ key: "session", label: "5h", usedPct, remainingPct: null, resetsAt }] }];
}

describe("[TC-PDNOTIFY-002] a usage window is announced once per reset across API restarts", () => {
  it("does not announce a window again after a restart, and does after its reset", async () => {
    const { sent, clock, start } = restartable();
    const resetsAt = seconds(clock.now + 60 * 60_000);
    await start().noteHeartbeat(HOST, [], claudeUsage(85, resetsAt));
    expect(sent).toHaveLength(1);

    const restarted = start();
    await restarted.noteHeartbeat(HOST, [], claudeUsage(90, resetsAt));
    await restarted.noteHeartbeat(HOST, [], claudeUsage(92, resetsAt));
    expect(sent).toHaveLength(1);

    clock.now += 61 * 60_000;
    await restarted.noteHeartbeat(HOST, [], claudeUsage(95, seconds(clock.now + 5 * 60 * 60_000)));
    expect(sent.map((notice) => notice.title)).toEqual([
      "claude (work) on build-1 has used 85% of its 5h limit",
      "claude (work) on build-1 has used 95% of its 5h limit",
    ]);
  });

  it("re-arms a window without a reset time once it drops under the line, after a restart too", async () => {
    const { sent, start } = restartable();
    await start().noteHeartbeat(HOST, [], claudeUsage(85, null));
    const restarted = start();
    await restarted.noteHeartbeat(HOST, [], claudeUsage(88, null));
    expect(sent).toHaveLength(1);
    await restarted.noteHeartbeat(HOST, [], claudeUsage(40, null));
    await restarted.noteHeartbeat(HOST, [], claudeUsage(86, null));
    expect(sent.map((notice) => notice.dedupeKey)).toEqual([
      "usage.threshold:h1:claude:work:session:open",
      "usage.threshold:h1:claude:work:session:open",
    ]);
  });

  it("announces when the delivery log cannot be read, rather than staying silent", async () => {
    const { sent, clock, state, start } = restartable();
    const resetsAt = seconds(clock.now + 60 * 60_000);
    await start().noteHeartbeat(HOST, [], claudeUsage(85, resetsAt));
    state.failing = true;
    await start().noteHeartbeat(HOST, [], claudeUsage(90, resetsAt));
    expect(sent.map((notice) => notice.event)).toEqual(["usage.threshold", "usage.threshold"]);
  });
});

describe("[TC-PDNOTIFY-005] session notices carry names and states, never what the terminal shows", () => {
  it("leaves the screen, the prompt and the account's secrets out of every notice", async () => {
    const { sent, notices, clock } = setup();
    const waiting: MuxSession = {
      name: "w1", tmuxId: "$1", attached: 1, windows: 1,
      activity: { state: "waiting", source: "screen", program: "claude", since: seconds(clock.now) },
    };
    await notices.noteHeartbeat(HOST, [waiting], []);
    const body = JSON.stringify(sent);
    expect(sent).toHaveLength(1);
    expect(body).toContain("claude");
    expect(Object.keys(sent[0] ?? {}).sort()).toEqual(["dedupeKey", "event", "localized", "message", "path", "title"]);
    // Each language is the same two fields, nothing more.
    expect(Object.values(sent[0]?.localized ?? {}).map((text) => Object.keys(text).sort())).toEqual([["message", "title"], ["message", "title"]]);
  });
});

describe("[TC-PDFLOW-029] a notice says what it is about, for the workflows that start on it", () => {
  it("names the fleet, the host, the session and its program, or the usage window", async () => {
    const sent: PdmuxNotice[] = [];
    const clock = { now: Date.parse("2026-12-09T12:00:00Z") };
    const notices = new SessionNotices({ emit: async (notice) => { sent.push(notice); } }, { usagePct: 90, now: () => clock.now });
    const host = { ...HOST, organizationId: "org-a" };
    await notices.noteHeartbeat(host, [session("w1", "$1", "waiting", seconds(clock.now))], []);
    await notices.noteHeartbeat(host, [session("w1", "$9", "busy")], [
      { provider: "claude", account: "work", windows: [{ key: "5h", label: "5 hours", usedPct: 95, remainingPct: null, resetsAt: seconds(clock.now) + 3600 }] } as AgentUsage,
    ]);
    expect(sent.map((notice) => [notice.event, notice.subject])).toEqual([
      ["session.waiting", { organizationId: "org-a", host: { id: "h1", label: "build-1" }, session: { name: "w1", program: "claude" } }],
      ["session.restarted", { organizationId: "org-a", host: { id: "h1", label: "build-1" }, session: { name: "w1", program: "claude" } }],
      ["usage.threshold", { organizationId: "org-a", host: { id: "h1", label: "build-1" }, usage: { provider: "claude", account: "work", window: "5 hours", usedPct: 95, resetsAt: new Date(clock.now + 3_600_000).toISOString() } }],
    ]);
  });

  it("an observer hears every notice with a subject, even when the notifier fails, and cannot break the send", async () => {
    const TEXT = noticeText(() => ({ title: "t", message: "m" }));
    const heard: ObservedNotice[] = [];
    const notices = new PdmuxNotices(async () => { throw new Error("no notifier here"); }, () => "https://pdmux.example");
    notices.observe(() => { throw new Error("observer bug"); });
    const stop = notices.observe((notice) => heard.push(notice));
    await notices.emit({ event: "host.offline", ...TEXT, dedupeKey: "host.offline:h1:1", subject: { organizationId: "org-a", host: { id: "h1", label: "build-1" } } });
    await notices.emit({ event: "workflow.notify", ...TEXT });
    stop();
    await notices.emit({ event: "host.offline", ...TEXT, dedupeKey: "host.offline:h1:2", subject: { organizationId: "org-a" } });
    expect(heard).toEqual([{ event: "host.offline", severity: "critical", dedupeKey: "host.offline:h1:1", subject: { organizationId: "org-a", host: { id: "h1", label: "build-1" } } }]);
  });
});
