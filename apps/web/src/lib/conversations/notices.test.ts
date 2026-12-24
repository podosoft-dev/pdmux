import { describe, expect, it } from "vitest";
import { notice } from "./notices";

describe("Conversation notices", () => {
  it("[TC-PDCOORD-230] skips initial data and reports changes without text", () => {
    const idle = { state: "idle", connected: true };
    const waiting = { state: "waiting", connected: true, askId: "a", askKind: "permission" };
    expect(notice(undefined, waiting)).toBeNull();
    expect(notice(waiting, waiting)).toBeNull();
    expect(notice(idle, waiting)).toBe("approval");
    expect(notice(waiting, { ...waiting, askId: "b", askKind: "question" })).toBe("question");
    expect(notice(waiting, { ...idle, lastRole: "assistant", lastMessageId: "m" })).toBe("reply");
    expect(notice(idle, { state: "offline", connected: false })).toBe("ended");
  });
});
