import { describe, expect, it } from "vitest";
import type { HostView } from "#lib/dashboard/types.js";
import { SESSIONS_MAX } from "#lib/notes/notes-model.js";
import { sessionAt } from "./model";
import type { ChatRef } from "./types";

type Known = Pick<HostView, "online" | "sessions">;
const tmux = (tmuxId: string) => ({ backend: "tmux", tmuxId, name: `name of ${tmuxId}` });
const native = (sessionId: string) => ({ backend: "native", sessionId, name: `name of ${sessionId}` });
const host = (sessions: unknown[], online = true): Known => ({ online, sessions: sessions as Known["sessions"] });
const ref = (backend: ChatRef["backend"], sessionKey: string): ChatRef => ({ hostId: "h1", backend, sessionKey });

describe("[TC-PDCOORD-325] what a host says of a session", () => {
  it("is the session it runs, by the id of its kind", () => {
    expect(sessionAt(host([tmux("$1"), tmux("$2")]), ref("tmux", "$2"))?.name).toBe("name of $2");
    expect(sessionAt(host([tmux("$1"), native("n1")]), ref("native", "n1"))?.name).toBe("name of n1");
    // An agent from before the native engine names no kind.
    expect(sessionAt(host([{ tmuxId: "$1", name: "old" }]), ref("tmux", "$1"))?.name).toBe("old");
  });

  it("is that there is none, only from a full report of a host that is online", () => {
    expect(sessionAt(host([]), ref("tmux", "$1"))).toBeNull();
    expect(sessionAt(host([tmux("$2")]), ref("tmux", "$1"))).toBeNull();
    expect(sessionAt(host([tmux("$2")], false), ref("tmux", "$1"))).toBeUndefined();
    expect(sessionAt(undefined, ref("tmux", "$1"))).toBeUndefined();
    expect(sessionAt({ online: true } as Known, ref("tmux", "$1"))).toBeUndefined();
    const full = Array.from({ length: SESSIONS_MAX }, (_, index) => tmux(`$${index + 10}`));
    expect(sessionAt(host(full), ref("tmux", "$1"))).toBeUndefined();
    expect(sessionAt(host(full.slice(1)), ref("tmux", "$1"))).toBeNull();
  });

  it("is nothing of a native session while no native one is reported: their engine may not have answered", () => {
    expect(sessionAt(host([tmux("$1")]), ref("native", "n1"))).toBeUndefined();
    expect(sessionAt(host([native("n2")]), ref("native", "n1"))).toBeNull();
  });
});
