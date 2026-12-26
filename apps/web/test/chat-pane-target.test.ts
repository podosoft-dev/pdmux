import { describe, expect, it } from "vitest";
import { followedSlot, paneTarget } from "../src/lib/chat/pane-target";

const HOST = "11111111-1111-4111-8111-111111111111";
const tmux = { id: "a", hostId: HOST, backend: "tmux" as const, tmuxId: "$3", session: "checkout-api" };
const bare = { id: "b", hostId: HOST, session: null };

describe("the session the chat follows", () => {
  it("[TC-PDCOORD-262] is the pane in focus, else the only pane", () => {
    expect(followedSlot([tmux, bare], "b")).toBe(bare);
    expect(followedSlot([tmux, bare], "a")).toBe(tmux);
    expect(followedSlot([tmux, null], null)).toBe(tmux);
    expect(followedSlot([tmux, bare], null)).toBeNull();
    expect(followedSlot([tmux, bare], "gone")).toBeNull();
    expect(followedSlot([null], null)).toBeNull();
  });

  it("[TC-PDCOORD-262] has a name and its host, keeps its id through a rename, and none for a pane without a stable id", () => {
    expect(paneTarget(tmux, "build-01", "shell")).toEqual({ hostId: HOST, backend: "tmux", sessionKey: "$3", name: "checkout-api", host: "build-01" });
    expect(paneTarget({ ...tmux, session: "renamed" }, null, "shell")).toMatchObject({ sessionKey: "$3", name: "renamed", host: null });
    expect(paneTarget({ ...tmux, label: "Checkout" }, null, "shell")?.name).toBe("Checkout");
    expect(paneTarget(bare, "build-01", "shell")).toBeNull();
    expect(paneTarget(null, "build-01", "shell")).toBeNull();
  });
});
