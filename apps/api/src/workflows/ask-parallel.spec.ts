import { describe, expect, it } from "bun:test";
import { asked, harness, idle, refused } from "./ask-desk.fixture";

describe("[TC-PDFLOW-706] a question asked while another command of the same message runs gets the AI's answer", () => {
  it("an answer refused while the same dialog is still open is judged once more, goes in, and no person is called", async () => {
    const h = harness();
    h.deliver(refused);
    h.queue(asked);
    await h.go(); // judged
    h.verdict();
    await h.go(); // pressed; the agent's look fell between two events of the CLI
    h.queue(asked); // the same occurrence, still open
    await h.go(); // refused: taken up again, judged once more
    expect(h.calls.filter((c) => c === "judge")).toHaveLength(2);
    h.verdict();
    await h.go(); // pressed again, and it goes in
    h.queue(idle);
    const end = await h.go();
    expect(end.kind === "done" ? end.branch : end.kind).toBe("idle");
    expect(h.calls.filter((c) => c === "send")).toHaveLength(2);
    expect(h.held).toEqual([]);
    expect(h.decisions().at(-1)?.by).toBe("ai");
  });

  it("refused a second time on the same occurrence, the question is a person's", async () => {
    const h = harness();
    h.deliver(refused, refused);
    h.queue(asked);
    await h.go(); // judged
    h.verdict();
    await h.go(); // pressed
    h.queue(asked);
    await h.go(); // refused once, still open: judged once more
    h.verdict();
    await h.go(); // pressed again
    h.queue(asked);
    await h.go(); // refused again, still open: a person's
    // Held as every hold is: its person is told, once, and their time starts now.
    expect(h.desk().held).toMatchObject({ id: "occ-1", why: "moved", since: h.now() });
    expect(h.held).toEqual(["occ-1"]);
    expect(h.calls.filter((c) => c === "judge")).toHaveLength(2);
    expect(h.decisions().at(-1)?.by).toBe("person");
  });
});
