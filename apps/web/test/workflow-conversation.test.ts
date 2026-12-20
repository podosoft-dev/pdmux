import { readFileSync } from "node:fs";

import { readConversation, readConversationPart, type Conversation } from "@pdmux/core";
import { ApiError } from "@podosoft/podokit-api-client";
import { render } from "svelte/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import ConversationEntries from "../src/lib/workflows/components/conversation-entries.svelte";
import RunStepDetail from "../src/lib/workflows/components/run-step-detail.svelte";
import { CONVERSATION_EVERY_MS, CONVERSATION_SOON_MS, conversationsOf, earlierPart, earlierText, entriesToShow, followConversation, mayPass, NOT_READ, problemText, type ConversationShown, type StepConversationView } from "../src/lib/workflows/conversation";
import type { WorkflowStepView } from "../src/lib/workflows/types";

const page = vi.hoisted(() => ({ data: { locale: "en", messages: {} as unknown } }));
vi.mock("$app/state", () => ({ page }));
beforeEach(() => { page.data = { locale: "en", messages: english }; });

const copy = english.workflows.runView.conversation;
const PLACE = "/home/dev/.claude/projects/shop/7c1e.jsonl";
const OTHER = "/home/dev/.claude/projects/shop/0aa1.jsonl";
const step = (nodeType: string, output: Record<string, unknown> | null, over: Partial<WorkflowStepView> = {}): WorkflowStepView =>
  ({ id: "s1", nodeId: "build", nodeType, status: "succeeded", attempt: 0, output, code: null, message: null, startedAt: "2026-12-18T05:00:00.000Z", finishedAt: "2026-12-18T05:01:00.000Z", decision: null, ...over }) as unknown as WorkflowStepView;
const detail = (one: WorkflowStepView, askConversation: unknown): string => render(RunStepDetail, { props: { step: one, node: null, session: null, now: 0, askConversation } as never }).body;

const line = (type: string, content: unknown, over: Record<string, unknown> = {}): string => `${JSON.stringify({ type, message: { content }, ...over })}\n`;
const says = (text: string, over: Record<string, unknown> = {}): string => line("assistant", [{ type: "text", text }], over);
const drawn = (conversation: Conversation, opened: string[] = []): string => render(ConversationEntries, { props: { conversation, name: "c", opened } }).body;
const textOf = (html: string): string => html.replace(/<!--.*?-->/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

describe("[TC-PDAUTO-375] the open step offers its conversation and reads nothing before it is asked to", () => {
  it("[TC-PDAUTO-375] a step that names a place has the button; nobody was asked for it", () => {
    const ask = vi.fn();
    for (const type of ["host.exec", "agent.start", "agent.wait", "agent.prompt", "agent.task"]) expect(textOf(detail(step(type, { exitCode: 0, transcriptPath: PLACE }), ask))).toContain("Show conversation");
    expect(ask).not.toHaveBeenCalled();
  });

  it("[TC-PDAUTO-375] a step without a place, and a page that is not told one, has none", () => {
    expect(detail(step("host.exec", { exitCode: 0 }), vi.fn())).not.toContain("workflow-step-conversation");
    expect(detail(step("http.request", { transcriptPath: PLACE }), vi.fn())).not.toContain("workflow-step-conversation");
    expect(detail(step("host.exec", { exitCode: 0, transcriptPath: PLACE }), null)).not.toContain("workflow-step-conversation");
  });

  it("[TC-PDAUTO-375] while a command is tried again, the newest attempt that named one is offered, by its number", () => {
    const tried = { earlierAttempts: 1, previousAttempts: [{ transcriptPath: OTHER }, { transcriptPath: PLACE }, { transcriptPath: PLACE }, { exitCode: 75 }] };
    const { newest, others } = conversationsOf({ nodeType: "host.exec", output: tried });
    expect(newest).toEqual({ attempt: 4, current: false, path: PLACE });
    // The third attempt looked at the same conversation; the second had another one.
    expect([...others]).toEqual([2]);
    const body = detail(step("host.exec", tried, { status: "waiting" }), vi.fn());
    expect(textOf(body)).toContain("Show conversation The conversation of attempt 4.");
  });

  it("[TC-PDAUTO-375] who said what, in order, each tool as one closed line", () => {
    const file = readFileSync(new URL("../../../packages/core/test/fixtures/conversation-transcript.jsonl", import.meta.url), "utf8");
    const body = drawn(readConversation(file));
    expect([...body.matchAll(/data-kind="(\w+)"/g)].map((found) => found[1])).toEqual(["prompt", "tool", "answer", "prompt", "tool", "answer"]);
    const text = textOf(body);
    expect(text).toContain("Tool Bash cat notes.txt Prompt".slice(0, 23));
    expect(text).toContain("Bash cat missing.txt Failed");
    // What came back is behind the line.
    expect(text).not.toContain("Exit code 1");
    const failed = readConversation(file).entries[4]!;
    expect(textOf(drawn(readConversation(file), [failed.id]))).toContain("Input cat missing.txt Result Exit code 1 cat: missing.txt: No such file or directory");
  });

  it("[TC-PDAUTO-375] what was written is text: no markup, no link, and nothing hidden or turned around", () => {
    const evil = "<img src=x onerror=alert(1)><script>x</script> [click](https://evil.example) https://evil.example \u202Egnp.exe a\u200Bb\u001B[31m\ttab\nnext 👨‍👩‍👧";
    const conversation = readConversation(line("user", evil) + says(evil) + line("assistant", [{ type: "tool_use", id: "toolu_12345678", name: "<b>x</b>", input: { command: evil } }]) + line("user", [{ type: "tool_result", tool_use_id: "toolu_12345678", content: evil }]));
    const body = drawn(conversation, [conversation.entries[2]!.id]);
    expect(body).not.toMatch(/<img|<script|<a[\s>]|<b>|href=/);
    expect(body).not.toMatch(/[\u202E\u200B\u001B]/);
    for (const shown of ["[U+202E]gnp.exe", "a[U+200B]b[U+001B][31m\ttab\nnext 👨‍👩‍👧"]) expect(body.split(shown).length - 1).toBeGreaterThanOrEqual(4);
  });

  it("[TC-PDAUTO-375] a subagent, a program's text, what was cut and what is no text each say so", () => {
    const text = textOf(drawn(readConversation(says("main") + says("help", { isSidechain: true }) + line("user", "done", { origin: { kind: "task-notification" } }) + line("user", [{ type: "image" }]) + says("x".repeat(9_000)))));
    expect(text).toContain("AI main AI Subagent help Added by a program done Prompt Parts that are not text are not shown: 1. AI xxx");
    expect(text).toContain(copy.cut);
  });
});

/** A server that answers with what is put in line for it. */
function following(goesOn: boolean, from: ConversationShown = NOT_READ) {
  const asked: Array<string | null> = [];
  const shown: ConversationShown[] = [];
  const answers: Array<StepConversationView | Error> = [];
  const stop = followConversation(
    async (since) => {
      asked.push(since);
      const answer = answers.shift() ?? { version: since ?? "none", unchanged: true };
      if (answer instanceof Error) throw answer;
      return answer;
    },
    (next) => shown.push(next),
    { hidden: () => false, onChange: () => () => {} },
    { goesOn, from },
  );
  return { asked, shown, answers, stop };
}
const view = (version: string, ...texts: string[]): StepConversationView => ({ version, ...readConversation(texts.map((text) => says(text)).join("")) });
const said = (shown: ConversationShown | undefined): string[] => (shown?.conversation?.entries ?? []).map((entry) => ("text" in entry ? entry.text : ""));

describe("[TC-PDAUTO-380] a conversation goes on while the step does", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("[TC-PDAUTO-380] asked again every five seconds, saying which one it has, and kept when nothing changed", async () => {
    const s = following(true);
    s.answers.push(view("a", "one"), { version: "a", unchanged: true }, view("b", "one", "two"));
    await vi.advanceTimersByTimeAsync(0);
    expect(said(s.shown.at(-1))).toEqual(["one"]);
    await vi.advanceTimersByTimeAsync(CONVERSATION_EVERY_MS);
    expect(said(s.shown.at(-1))).toEqual(["one"]);
    await vi.advanceTimersByTimeAsync(CONVERSATION_EVERY_MS);
    expect([s.asked, said(s.shown.at(-1))]).toEqual([[null, "a", "a"], ["one", "two"]]);
    s.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.asked).toHaveLength(3);
  });

  it("[TC-PDAUTO-380] of a step that is over it is read once; when a step ends, once more from what the page has", async () => {
    const s = following(false);
    s.answers.push(view("a", "one"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.asked).toEqual([null]);
    const ended = following(false, s.shown.at(-1));
    ended.answers.push(view("b", "one", "last"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect([ended.asked, said(ended.shown.at(-1))]).toEqual([["a"], ["one", "last"]]);
  });

  it("[TC-PDAUTO-380] one that came too soon is put again and said to nobody", async () => {
    const s = following(false);
    s.answers.push(new ApiError("CONVERSATION_SOON", "soon", 429), view("a", "one"));
    await vi.advanceTimersByTimeAsync(0);
    expect(s.shown).toEqual([]);
    await vi.advanceTimersByTimeAsync(CONVERSATION_SOON_MS);
    expect(said(s.shown.at(-1))).toEqual(["one"]);
  });

  it("[TC-PDAUTO-380] a host that goes off says so beside what was read, and is asked again; after the step nobody asks by himself", async () => {
    const s = following(true);
    s.answers.push(view("a", "one"), new ApiError("HOST_OFFLINE", "off", 409), view("b", "one", "two"));
    await vi.advanceTimersByTimeAsync(CONVERSATION_EVERY_MS);
    expect(s.shown.at(-1)).toMatchObject({ problem: "HOST_OFFLINE", goesOn: true });
    expect(said(s.shown.at(-1))).toEqual(["one"]);
    await vi.advanceTimersByTimeAsync(CONVERSATION_EVERY_MS);
    expect([s.shown.at(-1)?.problem, said(s.shown.at(-1))]).toEqual([null, ["one", "two"]]);
    const over = following(false);
    over.answers.push(new ApiError("HOST_OFFLINE", "off", 409));
    await vi.advanceTimersByTimeAsync(60_000);
    expect([over.asked.length, over.shown.at(-1)?.goesOn, mayPass("HOST_OFFLINE")]).toEqual([1, false, true]);
  });

  it("[TC-PDAUTO-380] a refusal that stays is not asked for again; a file that is not there yet is", async () => {
    for (const [code, status, again] of [["CONVERSATION_LINK", 403, false], ["HOST_NOT_FOUND", 404, false], ["HOST_FILES_TRANSFER_UNSUPPORTED", 409, false], ["CONVERSATION_MISSING", 404, true]] as const) {
      const s = following(true);
      s.answers.push(new ApiError(code, "no", status));
      await vi.advanceTimersByTimeAsync(CONVERSATION_EVERY_MS);
      expect([code, s.asked.length, mayPass(code)]).toEqual([code, again ? 2 : 1, again]);
      s.stop();
    }
  });

  it("[TC-PDAUTO-380] every refusal the server has is said in words, in both languages", () => {
    const server = readFileSync(new URL("../../api/src/workflows/step-conversation.ts", import.meta.url), "utf8");
    const codes = [...new Set([...server.matchAll(/"(CONVERSATION_[A-Z_]+)"/g)].map((found) => found[1]!))].filter((code) => code !== "CONVERSATION_SOON");
    expect(codes.length).toBeGreaterThan(9);
    for (const words of [copy, korean.workflows.runView.conversation] as const) {
      for (const code of [...codes, "HOST_OFFLINE", "HOST_NOT_FOUND", "SHARE_LEVEL_TOO_LOW", "HOST_DISABLED", "HOST_FILES_UNSUPPORTED", "HOST_FILES_TRANSFER_UNSUPPORTED"]) expect([code, problemText(code, words as typeof copy) !== words.problems.FAILED]).toEqual([code, true]);
      expect(problemText("SOMETHING_NEW", words as typeof copy)).toBe(words.problems.FAILED);
    }
  });

  it("[TC-PDAUTO-380] somebody who scrolled up keeps what they read: more below them comes, a lost start waits", () => {
    const [one, grown] = [readConversation(says("a") + says("b")), readConversation(says("a") + says("b") + says("c"))];
    const slid = readConversation(says("b", { uuid: "00000000-0000-4000-8000-000000000002" }) + says("c"));
    expect(entriesToShow(one, grown, false)).toBe(grown);
    expect(entriesToShow(one, slid, false)).toBe(one);
    expect(entriesToShow(one, slid, true)).toBe(slid);
    expect(entriesToShow(null, slid, false)).toBe(slid);
  });
});

describe("[TC-PDAUTO-511] an earlier part of the conversation", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const part = { version: "a", ...readConversationPart(new TextEncoder().encode(says("one")), { at: 7 }) };

  it("[TC-PDAUTO-511] where it begins comes with the newest part; an answer without it begins at the start", async () => {
    const s = following(true);
    s.answers.push(part, view("b", "two"));
    await vi.advanceTimersByTimeAsync(CONVERSATION_EVERY_MS);
    expect(s.shown.map((one) => one.conversation?.from)).toEqual([7, 0]);
    s.stop();
  });

  it("[TC-PDAUTO-511] one that came too soon is asked for again by itself, and nobody hears of it", async () => {
    const ask = vi.fn<() => Promise<StepConversationView>>().mockRejectedValueOnce(new ApiError("CONVERSATION_SOON", "soon", 429)).mockResolvedValueOnce(part);
    const got = earlierPart(ask, () => false);
    await vi.advanceTimersByTimeAsync(CONVERSATION_SOON_MS);
    expect(await got).toMatchObject({ from: 7, entries: [{ text: "one" }] });
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it("[TC-PDAUTO-512] a refusal is given back in the server's word, and an answer for a closed conversation is thrown away", async () => {
    expect(await earlierPart(() => Promise.reject(new ApiError("HOST_OFFLINE", "off", 409)), () => false)).toEqual({ problem: "HOST_OFFLINE" });
    let closed = false;
    expect(await earlierPart(async () => { closed = true; return part; }, () => closed)).toBeNull();
    expect(await earlierPart(() => { closed = true; return Promise.reject(new ApiError("HOST_OFFLINE", "off", 409)); }, () => closed)).toBeNull();
  });

  it("[TC-PDAUTO-511] what came of it is said: how many entries, that there were none, that it was the first part, or why there is none", () => {
    expect(earlierText(null, true, copy)).toBe("");
    expect(earlierText({ added: 12 }, false, copy)).toBe("Entries added above: 12.");
    expect(earlierText({ added: 0 }, false, copy)).toBe(copy.earlierNone);
    expect(earlierText({ added: 3 }, true, copy)).toBe(`Entries added above: 3. ${copy.fromStart}`);
    expect(earlierText({ problem: "CONVERSATION_CHANGED" }, false, copy)).toBe(copy.problems.CONVERSATION_CHANGED);
  });

  it("[TC-PDAUTO-511] a line that is too long is said to be left out, and is no other gap", () => {
    const text = (entry: Conversation["entries"][number]): string => textOf(drawn({ entries: [entry], startMissing: false, broken: 0, unknown: 0 }));
    expect(text({ kind: "gap", id: "a", longLine: true })).toBe(copy.longLine);
    expect(text({ kind: "gap", id: "a" })).toBe(copy.gap);
  });
});
