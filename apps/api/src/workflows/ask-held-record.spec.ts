import { describe, expect, it } from "bun:test";
import { ask, asked, harness, refused } from "./ask-desk.fixture";

describe("[TC-PDFLOW-716] a question handed to a person is recorded as waiting for them until they answer", () => {
  it("held by the judge: `held`, not `person`; the person's answer makes it theirs at the time the agent saw it", async () => {
    const h = harness();
    h.queue(asked);
    await h.go(); // judged
    h.verdict({ kind: "person" });
    await h.go(); // the AI leaves it to a person
    expect(h.desk().held).toMatchObject({ id: "occ-1", why: "judge" });
    expect(h.decisions().map((entry) => entry.by)).toEqual(["held"]);
    // The agent sees the dialog gone and the keys of a person 30 s after the hold.
    const typed = Math.floor(h.now() / 1000) + 30;
    h.later(40_000);
    h.look({ state: "working", ask: undefined, humanAnswerAt: typed } as never);
    h.queue({ kind: "wait", wakeKind: "session" });
    await h.go();
    expect(h.desk().held).toBeNull();
    expect(h.decisions()).toEqual([expect.objectContaining({ by: "person", at: new Date(typed * 1000).toISOString(), costUsd: 0.01 })]);
  });

  it("still open on the next look: stays `held`", async () => {
    const h = harness();
    h.queue(asked);
    await h.go();
    h.verdict({ kind: "person" });
    await h.go();
    h.look({ state: "waiting", ask } as never);
    h.queue({ kind: "wait", wakeKind: "session" });
    await h.go();
    expect(h.decisions().map((entry) => entry.by)).toEqual(["held"]);
  });

  it("an answer the agent refused once is taken up again with no record that waits for nobody", async () => {
    const h = harness();
    h.deliver(refused);
    h.queue(asked);
    await h.go();
    h.verdict();
    await h.go(); // pressed; refused once while the same dialog stays open
    h.queue(asked);
    await h.go(); // taken up again, judged once more
    expect(h.decisions()).toEqual([]);
    expect(h.desk().held).toBeNull();
  });
});
