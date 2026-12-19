import { heldPlace, holdClock, keepPlace, readBox } from "../src/lib/workflows/keep-place";
import { render } from "svelte/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@podosoft/podokit-api-client";
import english from "../src/lib/i18n/catalogs/app/en.json";
import RunStepDetail from "../src/lib/workflows/components/run-step-detail.svelte";
import { followOutput, LIVE_ASK_AGAIN_MS, LIVE_ASK_EVERY_MS, liveSentence, liveStreams, NOTHING_YET, shownText, type LiveShown, type LiveStepView } from "../src/lib/workflows/live-output";
import type { WorkflowStepView } from "../src/lib/workflows/types";

const page = vi.hoisted(() => ({ data: { locale: "en", messages: {} as unknown } }));
vi.mock("$app/state", () => ({ page }));

/** The answers as `GET …/steps/:stepId/output` gives them (`live-step.spec.ts` in the API holds them to the same shapes). */
const live = (version: string, stdout: string, over: Partial<LiveStepView> = {}): LiveStepView => ({ state: "live", connected: true, version, stdout: stdout ? [{ text: stdout, missing: false }] : [], stderr: [], ...over });

/** A page that can be hidden, and a server that answers with what is put in line for it. */
function setting() {
  let hidden = false;
  let change: () => void = () => {};
  const asked: Array<string | null> = [];
  const shown: LiveShown[] = [];
  const answers: Array<LiveStepView | Error> = [];
  const stop = followOutput(
    async (since) => {
      asked.push(since);
      const answer = answers.shift() ?? live("1", "");
      if (answer instanceof Error) throw answer;
      return answer;
    },
    (next) => shown.push(next),
    { hidden: () => hidden, onChange: (callback) => { change = callback; return () => { change = () => {}; }; } },
  );
  return { asked, shown, answers, stop, hide(next: boolean) { hidden = next; change(); } };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("[TC-PDAUTO-372] the open step asks for the output of a command that runs", () => {
  it("[TC-PDAUTO-372] once a second, saying which text it has, and keeps it when nothing changed", async () => {
    const s = setting();
    s.answers.push(live("a", "one\n"), { state: "live", connected: true, version: "a", unchanged: true }, live("b", "one\ntwo\n"));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(LIVE_ASK_EVERY_MS);
    expect(s.shown.at(-1)?.stdout).toEqual([{ text: "one\n", missing: false }]);
    await vi.advanceTimersByTimeAsync(LIVE_ASK_EVERY_MS);
    expect(s.asked).toEqual([null, "a", "a"]);
    expect(s.shown.at(-1)?.stdout).toEqual([{ text: "one\ntwo\n", missing: false }]);
    s.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.asked).toHaveLength(3);
  });

  it("[TC-PDAUTO-372] not while the page is hidden, and at once when it is seen again", async () => {
    const s = setting();
    await vi.advanceTimersByTimeAsync(0);
    s.hide(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.asked).toHaveLength(1);
    s.hide(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(s.asked).toHaveLength(2);
    s.stop();
  });

  it("[TC-PDAUTO-372] no more once it ended: what is shown stays until the stored result comes", async () => {
    const s = setting();
    s.answers.push(live("a", "one\n"), { state: "ended", connected: false, version: null });
    await vi.advanceTimersByTimeAsync(60_000);
    // Nor when the page is seen again.
    s.hide(true);
    s.hide(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.asked).toHaveLength(2);
    expect(s.shown).toHaveLength(1);
    expect(s.shown[0]?.stdout[0]?.text).toBe("one\n");
  });

  it("[TC-PDAUTO-372] a question without an answer is asked again later and takes nothing away; a refusal is not", async () => {
    const s = setting();
    s.answers.push(live("a", "one\n"), new Error("away"), live("b", "one\ntwo\n"), new ApiError("RUN_NOT_FOUND", "gone", 404));
    await vi.advanceTimersByTimeAsync(LIVE_ASK_EVERY_MS);
    expect(s.shown.at(-1)).toMatchObject({ state: "failed", stdout: [{ text: "one\n" }] });
    await vi.advanceTimersByTimeAsync(LIVE_ASK_AGAIN_MS - 1);
    expect(s.asked).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.shown.at(-1)).toMatchObject({ state: "live", stdout: [{ text: "one\ntwo\n" }] });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.asked).toHaveLength(4);
    expect(s.shown.at(-1)).toEqual({ ...NOTHING_YET, state: "refused" });
  });

  it("[TC-PDAUTO-372] somebody who scrolled up keeps the text they read; at the end they get the new one", () => {
    expect(shownText("a\nb\n", "a\nb\nc\n", false)).toBe("a\nb\nc\n");
    // The start went, or the stored result is only the end of it: the lines would slide under their eyes.
    expect(shownText("a\nb\n", "b\nc\n", false)).toBe("a\nb\n");
    expect(shownText("a\nb\n", "b\nc\n", true)).toBe("b\nc\n");
  });

  it("[TC-PDAUTO-372] missing text is said where it is missing; before the first line the stream is its end", () => {
    const gap = english.workflows.runView.live.gap;
    const streams = liveStreams({ stdout: [{ text: "b", missing: true }, { text: "d\n", missing: true }, { text: "f\n", missing: true }], stderr: [{ text: "", missing: true }] }, gap);
    expect(streams).toEqual([{ key: "stdout", text: `b\n${gap}\nd\n${gap}\nf\n`, cut: true }]);
  });
});

describe("what is said beside it", () => {
  const copy = english.workflows.runView.live;
  const shown = (over: Partial<LiveShown>): LiveShown => ({ ...NOTHING_YET, state: "live", ...over });

  it("[TC-PDAUTO-426] who may not see it is told that, not that there is none, and no more questions are asked", async () => {
    const s = setting();
    s.answers.push({ state: "withheld", connected: true, version: null });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.asked).toHaveLength(1);
    expect(liveSentence(s.shown[0] as LiveShown, copy)).toBe(copy.withheld);
    expect(copy.withheld).not.toBe(copy.nothingYet);
  });

  it("[TC-PDAUTO-374] an agent too old to send it: one line, and no more questions", async () => {
    const s = setting();
    s.answers.push({ state: "unsupported", connected: true, version: null });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.asked).toHaveLength(1);
    expect(liveSentence(s.shown[0] as LiveShown, copy)).toBe(copy.unsupported);
    expect(copy.unsupported).toMatch(/when the command ends.*[Uu]pdate the agent/);
  });

  it("[TC-PDAUTO-372] nothing printed, a host that is off and a server that does not answer are three things", () => {
    expect(liveSentence(NOTHING_YET, copy)).toBeNull();
    expect(liveSentence(shown({}), copy)).toBe(copy.nothingYet);
    expect(liveSentence(shown({ stdout: [{ text: "x", missing: false }] }), copy)).toBeNull();
    expect(liveSentence(shown({ connected: false, stdout: [{ text: "x", missing: false }] }), copy)).toBe(copy.offline);
    expect(liveSentence(shown({ state: "failed" }), copy)).toBe(copy.failed);
    expect(liveSentence(shown({ state: "refused" }), copy)).toBe(copy.refused);
  });
});

describe("the open step", () => {
  const step = (status: WorkflowStepView["status"], output: Record<string, unknown> | null): WorkflowStepView => ({
    id: "s1", nodeId: "build", nodeType: "host.exec", status, attempt: 0, branch: null, code: null, message: null, output, hostId: null, waitingFor: null, deadlineAt: null, decision: null,
    started: true, createdAt: "2026-12-14T08:00:00.000Z", startedAt: "2026-12-14T08:00:00.000Z", finishedAt: null,
  });
  const drawn = (one: WorkflowStepView): string => {
    page.data = { locale: "en", messages: english };
    return render(RunStepDetail, { props: { step: one, node: null, session: null, now: Date.parse("2026-12-14T08:00:10.000Z"), askOutput: async () => live("a", "x") } }).body;
  };

  it("[TC-PDAUTO-372] an ended command shows its stored result, errors first, and nothing of the live output", () => {
    const body = drawn(step("succeeded", { exitCode: 0, stdout: "built <b>all</b>\n", stderr: "careful\n", truncated: true }));
    expect([...body.matchAll(/data-stream="(\w+)"/g)].map((match) => match[1])).toEqual(["stderr", "stdout"]);
    expect(body).toContain("built &lt;b>all&lt;/b>");
    expect(body).not.toContain("workflow-step-live-said");
    expect(body).not.toContain("data-live");
  });

  it("[TC-PDAUTO-372] a command under way says nothing before the first answer", () => {
    expect(drawn(step("waiting", null))).not.toContain("workflow-step-live-said");
  });
});

describe("a box of output somebody reads", () => {
  /** A page of one open line with a box in it, as tall as `above` and the box; only what `keepPlace` asks of elements. */
  function page(above: number, { scrollTop = 0, read = true, conversation = false } = {}) {
    const style = new Map<string, string>();
    const at = { above };
    const height = 400;
    const slack = () => Number.parseFloat(style.get("--keep-slack") ?? "0") || 0;
    const full = () => at.above + 200 + slack();
    let top = scrollTop;
    const rect = (y: number, tall: number) => () => ({ top: y - top, bottom: y - top + tall, height: tall });
    const line = { tagName: "LI", isConnected: true, closest: () => line, getBoundingClientRect: () => rect(20, full() - 20)() };
    const box = { ...(conversation ? { tagName: "DIV", dataset: { scrollBox: "" } } : { tagName: "PRE" }), isConnected: true, closest: () => line, scrollHeight: 600, clientHeight: 150, scrollTop: read ? 40 : 450, getBoundingClientRect: () => rect(at.above, 150)() };
    const scroller = {
      clientHeight: height,
      style: { getPropertyValue: (name: string) => style.get(name) ?? "", setProperty: (name: string, value: string) => void style.set(name, value) },
      getBoundingClientRect: () => ({ top: 0, bottom: height, height }),
      querySelector: () => line,
      querySelectorAll: (what: string) => (what.split(", ").includes(conversation ? "[data-scroll-box]" : "pre") ? [box] : []),
      get scrollHeight() { return Math.max(height, full()); },
      get scrollTop() { return top; },
      set scrollTop(value: number) { top = Math.min(Math.max(0, value), Math.max(0, full() - height)); },
    };
    return { at, box, line, scroller: scroller as unknown as HTMLElement };
  }

  it("[TC-PDAUTO-374] stays where it is when text above it grows, on a page too short to scroll as well", async () => {
    for (const above of [100, 900]) {
      const p = page(above, { scrollTop: above === 900 ? 700 : 0 });
      const before = p.box.getBoundingClientRect().top;
      await keepPlace(p.scroller, readBox(p.scroller), () => (p.at.above += 16));
      expect(p.box.getBoundingClientRect().top, String(above)).toBe(before);
    }
  });

  it("[TC-PDAUTO-380] so does a conversation somebody reads, which is no box of output", async () => {
    const p = page(100, { conversation: true });
    const before = p.box.getBoundingClientRect().top;
    expect(heldPlace(p.scroller, "open", "places")).toBe(p.box);
    await keepPlace(p.scroller, readBox(p.scroller), () => (p.at.above += 16));
    expect(p.box.getBoundingClientRect().top).toBe(before);
  });

  it("[TC-PDAUTO-380] a clock that wraps a line above it moves nothing, and one that does not leaves the scroll alone", async () => {
    const p = page(900, { scrollTop: 700, conversation: true });
    let set = 0;
    const scroller = new Proxy(p.scroller, { get: (on, key) => Reflect.get(on, key) as unknown, set: (on, key, value) => (key === "scrollTop" && set++, Reflect.set(on, key, value)) });
    const before = p.box.getBoundingClientRect().top;
    await holdClock(scroller, () => undefined);
    expect(set).toBe(0);
    await holdClock(scroller, () => (p.at.above += 18));
    expect([set, p.box.getBoundingClientRect().top]).toEqual([1, before]);
    // Somebody further down, with the box out of sight, reads something else: the box does not pull them.
    p.scroller.scrollTop = 0;
    p.at.above = 2000;
    await holdClock(scroller, () => (p.at.above += 18));
    expect(set).toBe(1);
  });

  it("[TC-PDAUTO-374] is what the page holds when the run is read again; the open line where every box stands at its end", () => {
    const reading = page(100);
    expect(heldPlace(reading.scroller, "open", "places")).toBe(reading.box);
    const following = page(100, { read: false });
    expect(heldPlace(following.scroller, "open", "places")).toBe(following.line);
  });
});
