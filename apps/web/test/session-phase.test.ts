import { describe, expect, it } from "vitest";
import type { ActivityView } from "@pdmux/core";
import { sessionPhase } from "../src/lib/dashboard/session-phase";

const view = (tone: ActivityView["tone"]): ActivityView => ({ tone, state: "", program: null, ai: true, model: null, effort: null, age: { known: false, ageMs: 0, unit: "now", value: 0, stale: false } }) as ActivityView;

describe("[TC-PDWEB-090] a session's phase for the phone's home", () => {
  it("reads needs you, working, done and idle from the activity's tone", () => {
    expect(sessionPhase(view("attention"))).toBe("needs");
    expect(sessionPhase(view("working"))).toBe("working");
    expect(sessionPhase(view("ready"))).toBe("done");
    expect(sessionPhase(view("free"))).toBe("idle");
    expect(sessionPhase(view("program"))).toBe("idle");
    expect(sessionPhase(null)).toBe("idle");
  });

  it("[TC-PDCOORD-211] a text nobody sent is nobody's work: the session reads as before somebody typed", () => {
    expect(sessionPhase(view("typing"))).toBe("done");
  });
});
