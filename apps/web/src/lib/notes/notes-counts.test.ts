import { describe, expect, it, vi } from "vitest";
import { NoteCounts } from "./notes-counts.svelte";
import type { NoteCount } from "./types";

const HOST = "11111111-1111-4111-8111-111111111111";
const row = (unread: number): NoteCount => ({ hostId: HOST, backend: "tmux", sessionKey: "$3", unread, muted: false });
const SLOT = { hostId: HOST, backend: "tmux" as const, tmuxId: "$3" };

function feed() {
  const listeners = new Set<() => void>();
  return {
    onNotesChanged: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    send: () => {
      for (const listener of listeners) listener();
    },
    size: () => listeners.size,
  };
}

describe("[TC-PDWEB-253] one copy of the unread note counts for the shell", () => {
  it("[TC-PDWEB-253] reads on each notice, keeps what it had when a read fails, and stops listening", async () => {
    const answers: Array<NoteCount[] | Error> = [[row(2)], new Error("offline"), [row(0)]];
    const read = vi.fn(async () => {
      const next = answers.shift()!;
      if (next instanceof Error) throw next;
      return next;
    });
    const counts = new NoteCounts(read);
    const stream = feed();
    const stop = counts.listen(stream);
    stream.send();
    await vi.waitFor(() => expect(counts.unread(SLOT)).toBe(2));
    stream.send();
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(counts.unread(SLOT)).toBe(2);
    stream.send();
    await vi.waitFor(() => expect(counts.unread(SLOT)).toBe(0));
    stop();
    expect(stream.size()).toBe(0);
  });

  it("[TC-PDWEB-253] a notice during a read reads once more after it, so the last change is not lost", async () => {
    let release: (value: NoteCount[]) => void = () => {};
    const read = vi
      .fn<() => Promise<NoteCount[]>>()
      .mockImplementationOnce(() => new Promise((resolve) => (release = resolve)))
      .mockResolvedValueOnce([row(4)]);
    const counts = new NoteCounts(read);
    const first = counts.refresh();
    void counts.refresh();
    void counts.refresh();
    release([row(1)]);
    await first;
    await vi.waitFor(() => expect(counts.unread(SLOT)).toBe(4));
    expect(read).toHaveBeenCalledTimes(2);
  });
});
