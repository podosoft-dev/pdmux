import { describe, expect, it, vi } from "vitest";
import { NOTE_LINK_PER_MINUTE, NOTE_LINK_QUERY_MAX, NOTE_LINK_REST_MS, NOTE_LINK_RETRY_MS, NoteFileLinks } from "./note-file-links.svelte";
import { askedPaths, NOTE_PATHS_MAX, noteLines, spellings } from "./note-text";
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
const LEFT = "2026-12-18T01:00:00.000Z";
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
    expect(noteWriter({ createdAt: LEFT, from: other, to: session() })).toMatchObject({ hostId: "h2", tmuxId: "$7" });
    expect(noteWriter({ createdAt: LEFT, from: me, to: other })).toMatchObject({ hostId: "h2", tmuxId: "$7" });
    expect(noteWriter({ createdAt: LEFT, from: session({ backend: "native", sessionKey: "n1" }), to: other })).toMatchObject({ sessionId: "n1" });
    expect(noteWriter({ createdAt: LEFT, from: session({ ended: true }), to: session() })).toBeNull();
    expect(noteWriter({ createdAt: LEFT, from: { kind: "session", hidden: true }, to: session() })).toBeNull();
    expect(noteWriter({ createdAt: LEFT, from: { kind: "pdmux", key: "x", name: "pdmux" }, to: session() })).toBeNull();
  });

  it("[TC-PDCOORD-426] never asks the session that got the writer's tmux id after the note was left", async () => {
    const left = Date.parse(LEFT) / 1000;
    let sessions = [{ tmuxId: "$1", createdAt: left - 60 }];
    const resolve = vi.fn(async (_: unknown, asked: string[]) => asked.map(() => `folder ${sessions[0]!.createdAt}`));
    const links = new NoteFileLinks({ resolve, supports: () => true }, () => ({ online: true, sessions }) as never);
    const old = { createdAt: LEFT, from: session(), to: session() };
    vi.useFakeTimers();
    const writer = links.writer(old)!;
    links.want(writer, ["a.ts"]);
    await vi.advanceTimersByTimeAsync(NOTE_LINK_REST_MS);
    expect(links.answer(writer, "a.ts")).toBe(`folder ${left - 60}`);
    // tmux starts again: another session is the first one now. The old note still says that its writer runs.
    sessions = [{ tmuxId: "$1", createdAt: left + 60 }];
    expect(links.writer(old)).toBeNull();
    // And what the first session's folder held is no answer about the second one's.
    const next = links.writer({ ...old, createdAt: new Date((left + 90) * 1000).toISOString() })!;
    expect(links.answer(next, "a.ts")).toBeUndefined();
    vi.useRealTimers();
  });
});

describe("[TC-PDCOORD-413] asking which paths are files", () => {
  const slot = noteWriter({ createdAt: LEFT, from: session(), to: session() })!;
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

  /** As many names as fit in a note, each one a path, a side of a diff and a word glued to one. */
  const crafted = (seed: string): string => {
    let text = "";
    for (let index = 0; ; index += 1) {
      const more = `${text}${text ? (index % 8 ? " " : "\n") : ""}a/${seed}${index.toString(36)}.c\uac00`;
      if (more.length > 799) return text;
      text = more;
    }
  };

  it("[TC-PDCOORD-425] asks about a limited number of paths of one note, and about all of an ordinary one's", () => {
    const all = noteLines(crafted("x")).flatMap((line) => line.paths.flatMap(spellings));
    expect(all.length).toBeGreaterThan(200);
    expect(askedPaths(noteLines(crafted("x"))).length).toBeLessThanOrEqual(NOTE_PATHS_MAX);
    const real = Array.from({ length: 12 }, (_, index) => `- a/src/part-${index}/file.ts\ub97c \uace0\ucce4\uc2b5\ub2c8\ub2e4.`).join("\n");
    const asked = askedPaths(noteLines(real));
    for (let index = 0; index < 12; index += 1) expect(asked).toEqual(expect.arrayContaining([`a/src/part-${index}/file.ts`, `a/src/part-${index}/file.ts\ub97c`]));
    // A word is asked about with every spelling or not at all: half of them could open the wrong file.
    const words = noteLines(crafted("x")).flatMap((line) => line.paths);
    const cut = askedPaths(noteLines(crafted("x")));
    for (const word of words) expect([0, spellings(word).length]).toContain(spellings(word).filter((path) => cut.includes(path)).length);
  });

  it("[TC-PDCOORD-425] asks once about what stays on screen, however much that is", async () => {
    vi.useFakeTimers();
    const { resolve, links } = setup();
    const notes = Array.from({ length: 20 }, (_, index) => Array.from({ length: 40 }, (__, path) => `n${index}/f${path}.ts`));
    for (const one of notes) links.want(slot, one);
    for (let second = 0; second < 300; second += 1) {
      // A note that comes has the rest looked at again.
      if (second % 10 === 0) links.want(slot, [notes[0]![0]!])();
      await vi.advanceTimersByTimeAsync(1_000);
    }
    const asked = resolve.mock.calls.flatMap((call) => call[1]).filter((path) => !path.endsWith("1.ts"));
    expect([asked.length, new Set(asked).size]).toEqual([720, 720]);
    vi.useRealTimers();
  });

  it("[TC-PDCOORD-425] asks no more than its share in any minute, and goes on with the rest after it", async () => {
    vi.useFakeTimers();
    const sent: number[] = [];
    const resolve = vi.fn(async (_: unknown, asked: string[]) => (sent.push(Date.now()), asked.map((path) => path)));
    const links = new NoteFileLinks({ resolve, supports: () => true }, () => ({ online: true }) as never);
    const other = noteWriter({ createdAt: LEFT, from: session({ key: "k2", sessionKey: "$2" }), to: session() })!;
    const many = (name: string) => Array.from({ length: 480 }, (_, index) => `${name}/f${index}.ts`);
    links.want(slot, many("a"));
    links.want(other, many("b"));
    await vi.advanceTimersByTimeAsync(180_000);
    expect(sent).toHaveLength(120);
    for (const from of sent) expect(sent.filter((at) => at >= from && at < from + 60_000).length).toBeLessThanOrEqual(NOTE_LINK_PER_MINUTE);
    vi.useRealTimers();
  });

  it("[TC-PDCOORD-425] keeps the address of one request short, also for long names outside ASCII", async () => {
    vi.useFakeTimers();
    const { resolve, links } = setup();
    const long = [..."\uac00\ub098\ub2e4\ub77c\ub9c8\ubc14\uc0ac\uc544"].map((letter) => `${letter.repeat(500)}.md`);
    links.want(slot, [...long, ...paths]);
    await vi.advanceTimersByTimeAsync(NOTE_LINK_REST_MS);
    const asked = resolve.mock.calls.map((call) => call[1]);
    expect(asked.flat()).toEqual([...long, ...paths]);
    for (const batch of asked) expect(batch.map((path) => `&path=${encodeURIComponent(path)}`).join("").length).toBeLessThanOrEqual(NOTE_LINK_QUERY_MAX);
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
