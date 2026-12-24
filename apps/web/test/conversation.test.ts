import { expect, it } from "vitest";
import type { HostView } from "../src/lib/dashboard/types";
import { candidates, delivery, mergeMessages, sameTarget, validPrompt, type Message } from "../src/lib/conversations/model";

const target = { hostId: "h", backend: "tmux", sessionKey: "$1" } as const;

it("[TC-PDCOORD-228] only a supported AI with a stable session identity is offered", () => {
  const activity = { profile: "claude", state: "idle" };
  const host = { id: "h", sessions: [
    { name: "one", activity, tmuxId: "$1" },
    { name: "two", activity },
    { name: "three", activity: { profile: "other" }, tmuxId: "$2" },
    { name: "four", activity, backend: "native", sessionId: "s" },
  ] } as HostView;
  const rows = candidates(host);
  expect(rows.map((row) => row.name)).toEqual(["one", "four"]);
  expect(sameTarget(target, rows[0]!)).toBe(true);
  expect(sameTarget({ ...target, hostId: "other" }, rows[0]!)).toBe(false);
  expect(sameTarget(target, rows[1]!)).toBe(false);
});

it("[TC-PDCOORD-230] the last page can overlap the history without repeating a message", () => {
  const line = (id: string): Message => ({ id, text: id, createdAt: "2026-12-24T12:34:00Z", role: "user" });
  expect(mergeMessages([line("a"), line("b")], [line("b"), line("c")]).map((m) => m.id)).toEqual(["a", "b", "c"]);
});

it("[TC-PDCOORD-231] a missing delivery receipt never means the terminal did nothing", () => {
  const dispatch = { id: "1", status: "done", code: null, sentAt: null };
  expect(delivery(dispatch)).toBe("done");
  expect(delivery({ ...dispatch, status: "queued" })).toBe("pending");
  expect(delivery({ ...dispatch, status: "refused" })).toBe("refused");
  expect(delivery({ ...dispatch, status: "refused", sentAt: "2026-12-24T12:00:00Z" })).toBe("uncertain");
  expect(delivery({ ...dispatch, status: "needs-attention" })).toBe("uncertain");
});

it("[TC-PDCOORD-231] checks the terminal byte limit, control characters and command prefixes", () => {
  expect(validPrompt("What changed?\nList the files.")).toBe(true);
  for (const text of ["", "\n", "  !command", "/help", "a\x1bb", "a\tb", "a\x00b"]) expect(validPrompt(text)).toBe(false);
  expect(validPrompt("😀".repeat(1021))).toBe(true);
  expect(validPrompt("😀".repeat(1022))).toBe(false);
});
