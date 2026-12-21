/** What a run's page says of a `session.pick`'s choice: what it took, and the hosts and sessions it did not, in words. */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { render } from "svelte/server";
import { describe, expect, it } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import PickHosts from "../src/lib/workflows/components/pick-hosts.svelte";
import { fmt } from "../src/lib/i18n";
import { fieldMessages } from "../src/lib/workflows/node-form";
import { pickFacts, pickHosts, pickNoHost } from "../src/lib/workflows/pick-view";

type Output = Record<string, unknown> | null;
const en = english as never;
const copy = english.workflows.runView.pick;
const other = korean.workflows.runView.pick;
const step = (output: Output, over: object = {}) => ({ nodeType: "session.pick", status: "succeeded", code: null, output, createdAt: "2026-12-16T00:01:30.000Z", firstStartedAt: null, startedAt: "2026-12-16T00:01:30.000Z", ...over }) as never;
const taken = { hostId: "h2", hostLabel: "build-2", backend: "tmux", sessionKey: "$1", sessionName: "w1", leaseId: "l" };
const usage = { remainingPct: 50, window: "session", measuredAt: "2026-12-16T00:01:00.000Z", stale: false };
const host = (reason: string, over: object = {}) => ({ hostId: "h1", hostLabel: "build-1", reason, sessions: [], ...over });
const session = (reason: string, state: string | null = null) => ({ name: "w2", reason, state });
const why = (one: object, words = en) => pickHosts(step({ skipped: [one] }), words)!.hosts[0]!.why;
const sessionWhy = (reason: string, state: string | null = null, words = en) => pickHosts(step({ skipped: [host("no-session", { sessions: [session(reason, state)] })] }), words)!.hosts[0]!.sessions[0]!.why;
const left = (value: unknown, words = en, locale = "en") => pickFacts(step({ ...taken, usage: value }), words, locale).facts.find((fact) => fact.key === "left");

/** The reasons the server can give, read from its source: one without words here fails. */
const source = (path: string) => readFileSync(fileURLToPath(new URL(`../../api/src/${path}`, import.meta.url)), "utf8");
const reasons = (text: string, type: string) => [...(new RegExp(`export type ${type} =([^;]+);`).exec(text)?.[1] ?? "").matchAll(/"([a-z-]+)"/g)].map((found) => found[1]!);
const HOST_REASONS = reasons(source("workflows/pick-look.ts"), "HostSkipReason");
const SESSION_REASONS = [...reasons(source("automation/session-pool.ts"), "SessionRefusal"), ...reasons(source("workflows/pick-look.ts"), "SessionSkipReason")];

describe("[TC-PDWEB-548] what a pick took", () => {
  it("[TC-PDWEB-548] names the session and its host, and how much its account had left of which limit, and when", () => {
    const { facts } = pickFacts(step({ ...taken, usage, skipped: [] }), en, "en");
    expect(facts).toEqual([
      { key: "session", label: "Session taken", value: "w1" },
      { key: "host", label: "Host", value: "build-2" },
      { key: "left", label: "Usage left", value: "50% of its 5h limit", low: false, note: "measured 00:01:00" },
    ]);
    expect(left(usage, korean as never, "ko")).toMatchObject({ value: fmt(other.share, { pct: 50, window: korean.dash.usageWindow.session }), note: fmt(other.measured, { time: "00:01:00" }) });
  });

  it("[TC-PDWEB-548] says that a value was old, with its date when that is another day, and when nobody can say when", () => {
    const old = left({ ...usage, measuredAt: "2026-12-15T20:00:00.000Z", stale: true })!;
    expect(old.note).toMatch(/^measured .*15.*20.*, more than 2 hours before the pick$/);
    expect(left({ ...usage, measuredAt: null })!.note).toBe(copy.measuredUnknown);
    expect(left({ ...usage, measuredAt: "soon" })!.note).toBe(copy.measuredUnknown);
  });

  it("[TC-PDWEB-548] calls an account nobody measured that, not 0%, and says nothing where the order did not go by usage", () => {
    expect(left(null)).toEqual({ key: "left", label: copy.left, value: copy.notMeasured });
    expect(left({ ...usage, remainingPct: 0 })!.value).toBe("0% of its 5h limit");
    expect(pickFacts(step({ ...taken }), en, "en").facts.map((fact) => fact.key)).toEqual(["session", "host"]);
  });

  it("[TC-PDWEB-548] draws as low what the host card draws as low", () => {
    expect([left({ ...usage, remainingPct: 20 })!.low, left({ ...usage, remainingPct: 21 })!.low]).toEqual([true, false]);
  });

  it("[TC-PDWEB-548] says the share alone where no limit is named, or one this page has no name for", () => {
    const { window: _, ...unnamed } = { ...usage, remainingPct: 100 };
    for (const value of [unnamed, ...["", "weekly_opus", "constructor", 5].map((window) => ({ ...unnamed, window }))]) {
      expect(left(value)).toEqual({ key: "left", label: copy.left, value: "100%", low: false, note: "measured 00:01:00" });
      expect(left(value, korean as never, "ko")).toMatchObject({ value: "100%", note: fmt(other.measured, { time: "00:01:00" }) });
      expect(why(host("behind", { usage: value }))).toBe("Another host came first; this one had 100% left");
      expect(why(host("behind", { usage: value }), korean as never)).toBe(fmt(other.behindLeft, { share: "100%" }));
    }
    expect([...pickFacts(step({ ...taken, usage: unnamed }), en, "en").said]).toContain("usage");
  });

  it("[TC-PDWEB-548] [TC-PDWEB-551] says that all limits have reset in the host card's words, and calls the share no old value", () => {
    const reset = JSON.parse('{"remainingPct":100,"window":null,"measuredAt":"2026-12-15T20:00:00.000Z","stale":true}') as object;
    expect(left(reset)).toEqual({ key: "left", label: copy.left, value: "100%", low: false, note: "all limits reset" });
    expect(left(reset, korean as never, "ko")).toEqual({ key: "left", label: other.left, value: "100%", low: false, note: other.limitsReset });
    expect(left({ ...reset, stale: false, measuredAt: null })!.note).toBe("all limits reset");
    expect(why(host("behind", { usage: reset }))).toBe("Another host came first; this one had 100% left, all limits reset");
    expect(why(host("behind", { usage: reset }), korean as never)).toBe(fmt(other.behindReset, { share: "100%", reset: other.limitsReset }));
    expect([...pickFacts(step({ ...taken, usage: reset }), en, "en").said]).toContain("usage");
    // The card says when as well, which the output does not: without that, the words are its own.
    for (const words of [english, korean]) for (const card of [words.pdmux.usage.resetAgo, words.pdmux.usage.resetNow]) expect(card).toContain(words.workflows.runView.pick.limitsReset);
  });

  it("[TC-PDWEB-548] hides of the raw output exactly what it says", () => {
    const said = (output: Output, over: object = {}) => [...pickFacts(step(output, over), en, "en").said].sort();
    expect(said({ ...taken, usage, skipped: [] })).toEqual(["hostLabel", "sessionName", "skipped", "skippedMore", "usage"]);
    // A value of a shape nobody here can read stays where it was: in the rows.
    expect(said({ ...taken, usage: { remainingPct: "half" }, skipped: "none" })).toEqual(["hostLabel", "sessionName"]);
    // Another step's `skipped` is not a pick's.
    expect(said({ hostLabel: "build-2", skipped: [] }, { nodeType: "issue.find" })).toEqual([]);
  });
});

describe("[TC-PDWEB-548] the hosts it did not take", () => {
  it("[TC-PDWEB-548] has words for every reason the server gives, in both languages", () => {
    expect(HOST_REASONS).toEqual(expect.arrayContaining(["offline", "behind"]));
    expect(SESSION_REASONS).toEqual(expect.arrayContaining(["automation-off", "taken"]));
    for (const [words, unknown] of [[en, copy.unknownReason], [korean as never, other.unknownReason]] as const) {
      const hosts = HOST_REASONS.map((reason) => why(host(reason), words));
      const sessions = SESSION_REASONS.map((reason) => sessionWhy(reason, "busy", words));
      expect(new Set(hosts).size).toBe(HOST_REASONS.length);
      expect(new Set(sessions).size).toBe(SESSION_REASONS.length);
      expect([...hosts, ...sessions]).not.toContain(unknown);
    }
  });

  it("[TC-PDWEB-548] calls a state by the one word the panes have for it, and tells a shell and a program apart", () => {
    const { phase } = english.pdmux.pane;
    expect(["busy", "waiting", "idle", "draft"].map((state) => sessionWhy("state", state))).toEqual([phase.working, phase.needs, phase.done, phase.done].map((word) => `In another state: ${word}`));
    expect([sessionWhy("state", "shell"), sessionWhy("state", "program"), sessionWhy("state", null)]).toEqual([copy.state.shell, copy.state.program, copy.state.unknown]);
    expect(sessionWhy("state", "compacting")).toBe(copy.state.unnamed);
  });

  it("[TC-PDWEB-548] says what was left on a host that was behind, that it was old, or that nobody measured it", () => {
    expect(why(host("behind", { usage: { ...usage, remainingPct: 30, window: "weekly" } }))).toBe("Another host came first; this one had 30% of its 7d limit left");
    expect(why(host("behind", { usage: { ...usage, stale: true } }))).toBe("Another host came first; this one had 50% of its 5h limit left, an old value");
    expect(why(host("behind", { usage: null }))).toBe(copy.behindNotMeasured);
    expect(why(host("behind"))).toBe(copy.hosts.behind);
  });

  it("[TC-PDWEB-548] goes on past a reason it has no words for, and past what is no host at all", () => {
    for (const reason of ["asleep", "constructor", "", 7]) expect(why(host(reason as string))).toBe(copy.unknownReason);
    for (const reason of ["asleep", "toString"]) expect(sessionWhy(reason)).toBe(copy.unknownReason);
    const odd = pickHosts(step({ skipped: [null, "h1", { reason: "offline" }, { hostId: "h9", reason: "offline", sessions: "none" }, host("no-session", { sessions: [null, { reason: "held" }] })] }), en)!;
    expect(odd.hosts.map((one) => [one.name, one.sessions.length])).toEqual([["h9", 0], ["build-1", 0]]);
  });

  it("[TC-PDWEB-548] counts the ones not listed too, and says what the list is of", () => {
    const skipped = [host("offline"), host("no-session", { sessions: [session("held")], sessionsMore: 4 })];
    const of = (output: object, over: object = {}) => pickHosts(step({ skipped, skippedMore: 6, ...output }, over), en)!;
    expect(of(taken)).toMatchObject({ title: "Hosts not taken: 8", more: "and 6 more", foundNone: false });
    expect(of({}, { status: "waiting" })).toMatchObject({ title: "Hosts it looks at now: 8", foundNone: false });
    expect(of({}, { status: "failed", code: "NO_SESSION" })).toMatchObject({ title: "Hosts at its last look: 8", foundNone: true });
    expect(of({}, { status: "cancelled" })).toMatchObject({ title: "Hosts at its last look: 8", foundNone: false });
    expect(of(taken).hosts.map((one) => one.more)).toEqual([null, "and 4 more"]);
  });

  it("[TC-PDWEB-548] comes from the server as it opens: closed for several, open for one and where the step found none", () => {
    const opens = (skipped: object[], over: object = {}) => render(PickHosts, { props: { view: pickHosts(step({ skipped }, over), en)!, stepId: "s" } }).body.includes("workflow-pick-list");
    const two = [host("offline"), host("disabled")];
    expect([opens(two), opens(two, { status: "waiting" }), opens([host("offline")]), opens(two, { status: "failed", code: "NO_SESSION" })]).toEqual([false, false, true, true]);
  });

  it("[TC-PDWEB-548] says that no host is in scope only where the server said so, and claims nothing without the list", () => {
    expect(pickNoHost(step({ skipped: [] }, { status: "waiting" }), en)).toBe(copy.noHost);
    expect(pickNoHost(step({ skipped: [] }, { status: "failed", code: "NO_SESSION" }), en)).toBe(copy.noHost);
    // It took the only host there is; a run of the version before, or of a teammate's; a step that has not looked yet; another type.
    for (const output of [{ ...taken, skipped: [] }, { ...taken }, {}, null]) expect([pickNoHost(step(output), en), pickHosts(step(output), en)]).toEqual([null, null]);
    expect([pickNoHost(step({ skipped: [] }, { nodeType: "issue.get" }), en), pickHosts(step({ skipped: [host("offline")] }, { nodeType: "issue.get" }), en)]).toEqual([null, null]);
  });
});

describe("[TC-PDWEB-548] an order that needs a program", () => {
  it("[TC-PDWEB-548] says so under the order too, only while the program is missing", () => {
    const node = { type: "session.pick", config: { want: "shell", order: "mostRemaining" } };
    const missing = [{ code: "PICK_PROGRAM_REQUIRED", path: "nodes[1].config.program" }] as never;
    for (const words of [english.workflows, korean.workflows] as never[]) {
      const texts = words as unknown as typeof english.workflows;
      expect(fieldMessages(missing, node, "order", words)).toEqual([texts.sheet.orderNeedsProgram]);
      expect(fieldMessages(missing, node, "program", words)).toEqual([texts.issues.PICK_PROGRAM_REQUIRED]);
      expect(fieldMessages([], node, "order", words)).toEqual([]);
      expect(fieldMessages(missing, node, "tags", words)).toEqual([]);
    }
  });
});
