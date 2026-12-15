import { describe, expect, it } from "bun:test";
import { asked, harness, refused } from "./ask-desk.fixture";

/** A question the AI's answer to was refused twice on the same open dialog: a person's now (`moved`). */
async function refusedTwice(h: ReturnType<typeof harness>): Promise<void> {
  h.deliver(refused, refused);
  h.queue(asked);
  await h.go(); // judged
  h.verdict();
  await h.go(); // pressed, refused: still open, judged once more
  h.queue(asked);
  await h.go();
  h.verdict();
  await h.go(); // pressed again
  h.queue(asked);
  await h.go(); // refused again: a person's
}

describe("[TC-PDFLOW-714] a question held after the AI's answer was refused twice is told once, timed once, and ends", () => {
  it("tells its person once, keeps the time it was first held, and leaves by `waiting` when their minutes are up", async () => {
    const h = harness({ personMinutes: 30 });
    await refusedTwice(h);
    const since = h.now();
    expect(h.desk().held).toMatchObject({ id: "occ-1", why: "moved", since });
    expect(h.held).toEqual(["occ-1"]);

    h.later(10 * 60_000);
    h.queue(asked);
    const waiting = await h.go();
    expect(waiting).toMatchObject({ kind: "wait", wakeAt: new Date(since + 30 * 60_000) });
    expect(h.desk().held?.since).toBe(since);
    expect(h.held).toEqual(["occ-1"]);

    h.later(21 * 60_000);
    h.queue(asked);
    const end = await h.go();
    expect(end.kind === "done" ? end.branch : end.kind).toBe("waiting");
    expect(h.held).toEqual(["occ-1"]);
  });
});
