import { describe, expect, it, vi } from "vitest";
import { NOTE_LINK_REST_MS, NOTE_LINK_RETRY_MS, NoteFileLinks } from "./note-file-links.svelte";
import { noteLines, spellings } from "./note-text";
import { noteWriter } from "./note-writer";
import type { NoteEnd } from "./types";

const NOTE = [
  "배포 작업을 시작합니다.",
  "- scripts/deploy.sh:42 의 재시도 부분을 바꿉니다. 🙂",
  "  config/deploy.json 은 그대로 둡니다.",
  "   - **별표** `역따옴표` <b>글자</b>",
  "",
  "10. tests/test_add.py 를 돌립니다.",
  "끝입니다.",
].join("\n");

const session = (part: Partial<Extract<NoteEnd, { kind: "session"; hidden: false }>> = {}): NoteEnd =>
  ({ kind: "session", hidden: false, key: "k", hostId: "h1", hostLabel: "build-01", backend: "tmux", sessionKey: "$1", name: "issues", ended: false, endedAt: null, ...part });
const me: NoteEnd = { kind: "person", key: "p", name: "Haneul", mine: true };

describe("[TC-PDCOORD-411] a note's lines", () => {
  it("[TC-PDCOORD-411] keeps every character: the lines joined are the text", () => {
    for (const text of [NOTE, "  leading\r\n\n\n- \n-x\n\ttab 🙂\n", ""]) {
      expect(noteLines(text).map((line) => line.prefix + line.body).join("\n")).toBe(text);
    }
  });

  it("[TC-PDCOORD-411] sets list items and the lines under them after the marker, deeper ones further in", () => {
    const lines = noteLines(NOTE);
    expect(lines.map((line) => line.kind)).toEqual(["text", "item", "indented", "item", "blank", "item", "text"]);
    const [, item, under, nested, , numbered, after] = lines;
    expect(item!.prefix).toBe("- ");
    expect(item!.hang).toBeGreaterThan(0);
    expect(under!.hang).toBe(item!.hang);
    expect(nested!.hang).toBeGreaterThan(item!.hang);
    expect(numbered!.hang).toBeGreaterThan(item!.hang);
    expect(after!.hang).toBe(0);
  });
});

describe("[TC-PDCOORD-412] the words of a note that may be files", () => {
  const found = (text: string) => noteLines(text).flatMap((line) => line.paths);

  it("[TC-PDCOORD-412] takes a path with its line number, and cuts a particle off as one more spelling", () => {
    expect(found("- scripts/deploy.sh:42 의 재시도")).toMatchObject([{ path: "scripts/deploy.sh", line: 42 }]);
    expect(spellings(found("docs/notes.md를 보세요")[0]!)).toContain("docs/notes.md");
  });

  it("[TC-PDCOORD-413] leaves web addresses, words that hide or turn characters and too long paths as text", () => {
    expect(found("https://example.com/a/b.md file:///tmp/a.md")).toEqual([]);
    expect(found("see src/a\u200b.ts")).toEqual([]);
    expect(found("see \u202esrc/a.ts")).toEqual([]);
    expect(found(`${"d/".repeat(300)}a.ts`)).toEqual([]);
  });

  it("[TC-PDCOORD-412] asks the writer's own session, and for a person's note the session it was left for", () => {
    const other = session({ hostId: "h2", sessionKey: "$7" });
    expect(noteWriter({ from: other, to: session() })).toMatchObject({ hostId: "h2", tmuxId: "$7" });
    expect(noteWriter({ from: me, to: other })).toMatchObject({ hostId: "h2", tmuxId: "$7" });
    expect(noteWriter({ from: session({ backend: "native", sessionKey: "n1" }), to: other })).toMatchObject({ sessionId: "n1" });
    expect(noteWriter({ from: session({ ended: true }), to: session() })).toBeNull();
    expect(noteWriter({ from: { kind: "session", hidden: true }, to: session() })).toBeNull();
    expect(noteWriter({ from: { kind: "pdmux", key: "x", name: "pdmux" }, to: session() })).toBeNull();
  });
});

describe("[TC-PDCOORD-413] asking which paths are files", () => {
  const slot = noteWriter({ from: session(), to: session() })!;
  const paths = Array.from({ length: 10 }, (_, index) => `src/f${index}.ts`);
  const setup = (online = true) => {
    const resolve = vi.fn(async (_: unknown, asked: string[]) => asked.map((path) => (path.endsWith("1.ts") ? null : path)));
    const links = new NoteFileLinks({ resolve, supports: () => true }, () => ({ online }) as never);
    return { resolve, links };
  };

  it("[TC-PDCOORD-413] asks in batches of the route's size, once for two notes, and keeps the answers", async () => {
    vi.useFakeTimers();
    const { resolve, links } = setup();
    const leave = [links.want(slot, paths), links.want(slot, paths)];
    await vi.advanceTimersByTimeAsync(NOTE_LINK_REST_MS);
    expect(resolve.mock.calls.map((call) => call[1].length)).toEqual([8, 2]);
    expect([links.answer(slot, paths[0]!), links.answer(slot, paths[1]!)]).toEqual([paths[0], null]);
    for (const one of leave) one();
    links.want(slot, paths);
    await vi.advanceTimersByTimeAsync(NOTE_LINK_REST_MS);
    expect(resolve).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it("[TC-PDCOORD-413] asks nothing for a note that left the screen or a host that is away", async () => {
    vi.useFakeTimers();
    const passed = setup();
    passed.links.want(slot, paths)();
    const away = setup(false);
    away.links.want(slot, paths);
    await vi.advanceTimersByTimeAsync(10 * NOTE_LINK_RETRY_MS);
    expect(passed.resolve).not.toHaveBeenCalled();
    expect(away.resolve).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("[TC-PDCOORD-413] takes no answer for no file: it asks again later, three times at most", async () => {
    vi.useFakeTimers();
    const { resolve, links } = setup();
    resolve.mockRejectedValue(new Error("busy"));
    links.want(slot, paths);
    await vi.advanceTimersByTimeAsync(10 * NOTE_LINK_RETRY_MS);
    expect(resolve).toHaveBeenCalledTimes(3);
    expect(links.answer(slot, paths[0]!)).toBeUndefined();
    vi.useRealTimers();
  });
});
