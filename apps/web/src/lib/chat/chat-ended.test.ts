import type { ChatPin } from "@pdmux/core";
import { describe, expect, it } from "vitest";
import { ChatPanel, type PanelPlace } from "./chat-panel.svelte";
import { ComposerState } from "./composer-state.svelte";
import { paneTarget } from "./pane-target";
import type { ChatTarget } from "./types";

/** tmux gives a number again. These are the places that kept one across the end of its session. */

const deploy: ChatTarget = { hostId: "h1", backend: "tmux", sessionKey: "$2", name: "deploy", host: "build-01" };
const other: ChatTarget = { ...deploy, sessionKey: "$7", name: "logs" };
const host = (...sessions: { tmuxId: string; name: string; createdAt?: number }[]) => ({
  id: "h1", online: true, sessions: sessions.map((one) => ({ backend: "tmux" as const, attached: 0, windows: 1, ...one })),
});
const DEPLOY = { tmuxId: "$2", name: "deploy", createdAt: 100 };
const PAYROLL = { tmuxId: "$2", name: "payroll", createdAt: 200 };
const LOGS = { tmuxId: "$7", name: "logs", createdAt: 50 };

function saved(pin: ChatPin | null = null): PanelPlace {
  const state = { open: true, pin };
  return {
    get open() { return state.open; },
    get pin() { return state.pin; },
    setOpen: (open) => { state.open = open; },
    setPin: (next) => { state.pin = next; },
  };
}
const pin = (more: Partial<ChatPin> = {}): ChatPin => ({ hostId: "h1", backend: "tmux", sessionKey: "$2", name: "deploy", ...more });

describe("a pin and the end of its session", () => {
  function pinned(): ChatPanel {
    const panel = new ChatPanel();
    panel.place = saved();
    panel.reported([host(DEPLOY, LOGS)]);
    panel.show(deploy);
    panel.togglePin();
    panel.follow(other);
    expect(panel.target?.name).toBe("deploy");
    return panel;
  }

  it("[TC-PDCOORD-263] keeps when the session was created", () => {
    expect(pinned().pin).toEqual(pin({ createdAt: 100 }));
  });

  it("[TC-PDCOORD-263] [TC-PDCOORD-320] is not saved past the end of the session, whose chat stays all the same", () => {
    const panel = pinned();
    panel.reported([host(LOGS)]);
    expect([panel.pin, panel.pinned, panel.target?.name, panel.target?.life]).toEqual([null, true, "deploy", undefined]);
    // Whatever has the focus, and whatever becomes of its id.
    panel.follow({ ...other, sessionKey: "$9", name: "docs" });
    panel.follow(other);
    for (const next of [PAYROLL, { ...PAYROLL, createdAt: 300 }]) panel.reported([host(next, LOGS)]);
    panel.follow({ ...deploy, name: "payroll" });
    expect([panel.pin, panel.pinned, panel.target?.name, panel.target?.life, panel.showing(deploy)]).toEqual([null, true, "deploy", 0, false]);
  });

  it("[TC-PDCOORD-256] [TC-PDCOORD-320] stays with its session when its id is another's in one report", () => {
    const panel = pinned();
    panel.reported([host(PAYROLL, LOGS)]);
    expect([panel.pin, panel.pinned, panel.target?.name, panel.target?.life]).toEqual([null, true, "deploy", 0]);
  });

  it("[TC-PDCOORD-320] ended, it goes when the person unpins, closes, leaves or opens another", () => {
    const over = (): ChatPanel => {
      const panel = pinned();
      panel.reported([host(PAYROLL, LOGS)]);
      return panel;
    };
    const unpinned = over();
    unpinned.togglePin();
    expect([unpinned.open, unpinned.pinned, unpinned.target?.name]).toEqual([true, false, "logs"]);
    const closed = over();
    closed.close();
    closed.openHere();
    expect([closed.pinned, closed.target?.name]).toEqual([false, "logs"]);
    const left = over();
    left.leave();
    expect([left.pinned, left.target?.name]).toEqual([false, "logs"]);
    // A pinned panel stays pinned, to the session asked for now: here the one that has the id.
    const turned = over();
    turned.show({ ...deploy, name: "payroll" });
    expect([turned.pin, turned.target?.name, turned.target?.life]).toEqual([pin({ name: "payroll", createdAt: 200 }), "payroll", undefined]);
    const same = pinned();
    same.reported([host(LOGS)]);
    same.show(deploy);
    same.follow({ ...other, sessionKey: "$9", name: "docs" });
    expect([same.pin, same.pinned, same.target?.name]).toEqual([null, true, "deploy"]);
  });

  it("[TC-PDCOORD-320] a closed panel has nothing to stay, and one that only follows turns to the pane's next session", () => {
    const closed = pinned();
    closed.close();
    closed.reported([host(LOGS)]);
    closed.openHere();
    expect([closed.pin, closed.pinned, closed.target?.name]).toEqual([null, false, "logs"]);
    const following = new ChatPanel();
    following.follow(deploy);
    following.openHere();
    for (const report of [host(DEPLOY), host(), host(PAYROLL)]) following.reported([report]);
    following.follow({ ...deploy, name: "payroll" });
    expect([following.pinned, following.target?.name, following.target?.life, following.life(deploy)]).toEqual([false, "payroll", undefined, 1]);
  });

  it("[TC-PDCOORD-320] one that ended while another screen was up is there again, ended, on the way back", () => {
    const panel = pinned();
    const place = panel.place;
    panel.place = null;
    panel.reported([host(LOGS)]);
    panel.place = place;
    panel.reported([host(LOGS)]);
    expect([panel.pin, panel.pinned, panel.target?.name]).toEqual([null, true, "deploy"]);
    // Opened after its end: nothing says whose messages its id would name now.
    panel.reported([host(PAYROLL, LOGS)]);
    expect([panel.pinned, panel.target?.name]).toEqual([false, "logs"]);
  });

  it("[TC-PDCOORD-263] saved, it is dropped by the first report with another creation time, and kept through a rename", () => {
    const read = (kept: ChatPin, ...sessions: Parameters<typeof host>): ChatPin | null => {
      const panel = new ChatPanel();
      panel.place = saved(kept);
      panel.reported([host(...sessions)]);
      return panel.pin;
    };
    expect(read(pin({ createdAt: 100 }), PAYROLL)).toBeNull();
    expect(read(pin({ createdAt: 100 }), { ...DEPLOY, name: "release" })).toEqual(pin({ createdAt: 100 }));
    // One saved before pins had the time goes by its name, and has the time from then on.
    expect(read(pin(), PAYROLL)).toBeNull();
    expect(read(pin(), DEPLOY)).toEqual(pin({ createdAt: 100 }));
    // A report that does not name it says nothing about it.
    expect(read(pin({ createdAt: 100 }), LOGS)).toEqual(pin({ createdAt: 100 }));
  });

  it("[TC-PDCOORD-263] a session named by its chat cannot be pinned", () => {
    const panel = new ChatPanel();
    panel.show({ ...deploy, chat: "c1" });
    panel.togglePin();
    expect(panel.pin).toBeNull();
  });
});

describe("a session whose id is another's in the first report that says so", () => {
  const key = "h1/tmux/$2";
  const TEXT = "for deploy 🚀";
  /** Pinned, with a text in its box, and the focus elsewhere. */
  function pinned(text = TEXT): ChatPanel {
    const panel = new ChatPanel();
    panel.place = saved();
    panel.reported([host(DEPLOY, LOGS)]);
    panel.show(deploy);
    panel.togglePin();
    panel.follow(other);
    if (text) panel.boxOf(deploy).write(text, "ai");
    return panel;
  }
  /** Another page is up as the id becomes another's. */
  function away(panel: ChatPanel, ...reports: Parameters<typeof host>[]): void {
    const { place } = panel;
    panel.place = null;
    panel.leave();
    for (const report of reports) panel.reported([host(...report)]);
    panel.place = place;
    panel.leave();
    panel.reported([host(...reports.at(-1)!)]);
  }
  const as = (panel: ChatPanel) => [panel.pin, panel.pinned, panel.target?.name, panel.target?.life, panel.target && panel.boxOf(panel.target).left];
  const next = { ...deploy, name: "payroll" };
  const nothing = (panel: ChatPanel) => {
    const box = panel.boxOf(next);
    return [box.text, box.left, panel.drafts.get(key)];
  };

  it("[TC-PDCOORD-323] leaves the text with the pinned chat, from a closed panel and from another page", () => {
    const closed = pinned();
    closed.close();
    closed.drawn(false);
    closed.reported([host(PAYROLL, LOGS)]);
    closed.drawn(false);
    closed.openHere();
    closed.drawn(true);
    const back = pinned();
    away(back, [PAYROLL, LOGS]);
    for (const panel of [closed, back]) {
      expect(as(panel)).toEqual([null, true, "deploy", 0, TEXT]);
      expect(nothing(panel)).toEqual(["", "", undefined]);
      panel.togglePin();
      expect(as(panel)).toEqual([null, false, "logs", undefined, ""]);
    }
  });

  it("[TC-PDCOORD-323] leaves it there when this window first hears of the id with the other session", () => {
    const panel = new ChatPanel();
    panel.place = saved(pin({ createdAt: 100 }));
    panel.reported([host(LOGS)]);
    panel.boxOf(deploy).write(TEXT, "note");
    panel.reported([host(PAYROLL, LOGS)]);
    expect(as(panel)).toEqual([null, true, "deploy", 0, TEXT]);
    expect(nothing(panel)).toEqual(["", "", undefined]);
  });

  it("[TC-PDCOORD-323] takes nothing from the box of the session that has the id now", () => {
    const panel = pinned();
    const { place } = panel;
    panel.place = null;
    panel.reported([host(PAYROLL, LOGS)]);
    // A notice of a note, before that box was ever drawn.
    panel.noteFirst(next);
    panel.place = place;
    panel.reported([host(PAYROLL, LOGS)]);
    // The one that ended says so on screen, which empties its box once more.
    panel.boxOf(panel.target!).forget();
    expect([panel.target?.life, panel.drafts.get(key), panel.boxOf(next).to]).toEqual([0, { text: "", to: "note" }, "note"]);
    panel.boxOf(next).write("for payroll", "note");
    panel.reported([host(PAYROLL, LOGS)]);
    expect([panel.boxOf(next).text, panel.boxOf(panel.target!).left]).toEqual(["for payroll", TEXT]);
  });

  it("[TC-PDCOORD-323] gives a chat its own text, not that of another session that had the id in between", () => {
    const panel = pinned();
    const { place } = panel;
    panel.place = null;
    panel.reported([host(PAYROLL, LOGS)]);
    panel.boxOf(next).write("for payroll", "ai");
    panel.reported([host({ ...PAYROLL, name: "release", createdAt: 300 }, LOGS)]);
    panel.place = place;
    panel.reported([host({ ...PAYROLL, name: "release", createdAt: 300 }, LOGS)]);
    expect(as(panel)).toEqual([null, true, "deploy", 0, TEXT]);
    expect(nothing(panel)).toEqual(["", "", undefined]);
  });

  it("[TC-PDCOORD-323] leaves it with a chat opened again after the end", () => {
    const panel = pinned();
    panel.togglePin();
    panel.reported([host(LOGS)]);
    panel.show(deploy);
    panel.reported([host(PAYROLL, LOGS)]);
    expect([panel.target?.name, panel.target?.life, panel.boxOf(panel.target!).left]).toEqual(["deploy", 0, TEXT]);
    expect(nothing(panel)).toEqual(["", "", undefined]);
  });

  it("[TC-PDCOORD-323] keeps no chat for one with nothing written, and none where the panel only follows", () => {
    const closed = pinned("");
    closed.close();
    closed.reported([host(PAYROLL, LOGS)]);
    closed.openHere();
    const back = pinned("");
    away(back, [PAYROLL, LOGS]);
    for (const panel of [closed, back]) expect(as(panel)).toEqual([null, false, "logs", undefined, ""]);
    const following = new ChatPanel();
    following.follow(deploy);
    following.openHere();
    following.reported([host(DEPLOY)]);
    following.boxOf(deploy).write(TEXT, "ai");
    following.reported([host(PAYROLL)]);
    following.follow(next);
    expect([...as(following), following.life(next)]).toEqual([null, false, "payroll", undefined, "", 1]);
  });
});

describe("a chat opened again after its session ended", () => {
  it("[TC-PDCOORD-322] is known to be over until its id is reported again", () => {
    const panel = new ChatPanel();
    panel.reported([host(DEPLOY, LOGS)]);
    expect(panel.past(deploy)).toBeUndefined();
    panel.reported([host(LOGS)]);
    for (const focus of [other, deploy]) panel.follow(focus);
    expect([panel.past(deploy)?.born, panel.past(other)]).toEqual([100, undefined]);
    // The one that ended then is another chat, by its own name.
    expect(panel.past({ ...deploy, endedAt: "2026-12-26T00:00:00.000Z" })).toBeUndefined();
    panel.reported([host(PAYROLL, LOGS)]);
    expect(panel.past(deploy)).toBeUndefined();
  });
});

describe("a session missing from one report and back in the next", () => {
  const key = "h1/tmux/$2";
  const missed = (panel: ChatPanel): void => {
    for (const report of [host(LOGS), host(DEPLOY, LOGS)]) panel.reported([report]);
  };
  function started(open = true): ChatPanel {
    const panel = new ChatPanel();
    panel.place = saved();
    panel.place.setOpen(open);
    panel.follow(other);
    panel.reported([host(DEPLOY, LOGS)]);
    return panel;
  }
  function boxOf(panel: ChatPanel): ComposerState {
    const box = new ComposerState(panel.drafts, key);
    panel.composers.set(key, box);
    return box;
  }

  it("[TC-PDCOORD-324] has its draft again, for the one it was for", () => {
    const panel = started();
    const box = boxOf(panel);
    box.write("for deploy", "note");
    missed(panel);
    expect([box.text, box.to, box.left, panel.drafts.get(key), panel.life(deploy)]).toEqual(["for deploy", "note", "", { text: "for deploy", to: "note" }, 0]);
    // A box that was never drawn: a reply to a note must not turn into one for the terminal.
    const undrawn = started();
    undrawn.noteFirst(deploy);
    missed(undrawn);
    expect(new ComposerState(undrawn.drafts, key).to).toBe("note");
    // The one with its id later finds nothing of it.
    panel.reported([host(PAYROLL, LOGS)]);
    expect([panel.drafts.get(key), new ComposerState(panel.drafts, key).text]).toEqual([undefined, ""]);
  });

  it("[TC-PDCOORD-324] has the words back by its native id, which no other session gets", () => {
    const native = { id: "h1", online: true, sessions: ["n1", "n2"].map((sessionId) => ({ name: sessionId, backend: "native" as const, sessionId, attached: 0, windows: 1 })) };
    const panel = new ChatPanel();
    panel.reported([native]);
    const box = new ComposerState(panel.drafts, "h1/native/n1");
    panel.composers.set("h1/native/n1", box);
    box.write("for n1", "ai");
    panel.reported([{ ...native, sessions: native.sessions.slice(1) }]);
    expect(box.text).toBe("");
    panel.reported([native]);
    expect([box.text, box.to]).toEqual(["for n1", "ai"]);
  });

  it("[TC-PDCOORD-324] a delivery nobody can vouch for still holds the next one, and what went meanwhile is not there again", async () => {
    let arrive = (): void => undefined;
    const box = new ComposerState(new Map(), key, {
      send: () => Promise.reject(new Error("lost")),
      note: () => new Promise<void>((done) => (arrive = done)),
    } as never);
    box.write("typed or not", "ai");
    await box.sendAi("c1", undefined);
    expect(box.uncertain).toBe(true);
    box.forget();
    box.back();
    expect([box.uncertain, box.text]).toEqual([true, "typed or not"]);
    box.write("a note on its way", "note");
    const sent = box.sendNote({ hostId: "h1", backend: "tmux", tmuxId: "$2" }, () => "no");
    box.forget();
    arrive();
    await sent;
    box.back();
    expect([box.text, box.left]).toEqual(["", ""]);
  });

  it("[TC-PDCOORD-324] keeps its pin, the saved one too, whether the panel is open, closed or another page is up", () => {
    const pinned = (open: boolean): ChatPanel => {
      const panel = started(open);
      panel.place!.setPin(pin({ createdAt: 100 }));
      return panel;
    };
    const as = (panel: ChatPanel) => [panel.pin, panel.pinned, panel.open, panel.target?.name];
    for (const open of [true, false]) {
      const panel = pinned(open);
      missed(panel);
      expect(as(panel)).toEqual([pin({ createdAt: 100 }), true, open, "deploy"]);
      panel.togglePin();
      expect(as(panel)).toEqual([null, false, open, "logs"]);
    }
    const left = pinned(true);
    const { place } = left;
    left.reported([host(LOGS)]);
    left.leave();
    left.place = null;
    left.reported([host(DEPLOY, LOGS)]);
    expect([left.pin, place!.pin]).toEqual([null, pin({ createdAt: 100 })]);
    // The end that comes after it is one: the chat stays, as an ended one.
    const over = pinned(true);
    missed(over);
    over.reported([host(PAYROLL, LOGS)]);
    expect([...as(over), over.target?.life]).toEqual([null, true, true, "deploy", 0]);
  });

  it("[TC-PDCOORD-324] gives no pin back over what the person chose while it was missing", () => {
    const panel = started();
    panel.show(deploy);
    panel.togglePin();
    panel.reported([host(LOGS)]);
    panel.togglePin();
    panel.reported([host(DEPLOY, LOGS)]);
    expect([panel.pin, panel.target?.name]).toEqual([null, "logs"]);
    panel.show(deploy);
    panel.togglePin();
    panel.reported([host(LOGS)]);
    panel.show(other);
    panel.reported([host(DEPLOY, LOGS)]);
    expect([panel.pin?.sessionKey, panel.target?.name]).toEqual(["$7", "logs"]);
  });

  it("[TC-PDCOORD-324] stays opened as it was: until the focus moves, and with its thread once its id is another's", () => {
    const panel = started();
    panel.show(deploy);
    missed(panel);
    expect([panel.target?.name, panel.target?.life, panel.showing(deploy)]).toEqual(["deploy", undefined, true]);
    // Opened while it was missing, it is known now whose the id is.
    panel.close();
    panel.reported([host(LOGS)]);
    panel.show(deploy);
    panel.reported([host(DEPLOY, LOGS)]);
    panel.reported([host(PAYROLL, LOGS)]);
    expect([panel.target?.name, panel.target?.life]).toEqual(["deploy", 0]);
    panel.follow({ ...other, sessionKey: "$9", name: "docs" });
    expect(panel.target?.name).toBe("docs");
  });
});

describe("a session opened by a press, and the pane in focus", () => {
  it("[TC-PDCOORD-256] [TC-PDCOORD-144] stays to be read when it ends, also once its id is another session's", () => {
    const panel = new ChatPanel();
    panel.follow(other);
    panel.reported([host(DEPLOY, LOGS)]);
    panel.show(deploy);
    panel.reported([host(LOGS)]);
    expect([panel.target?.name, panel.life(deploy)]).toEqual(["deploy", 0]);
    for (const next of [PAYROLL, { ...PAYROLL, createdAt: 300 }]) panel.reported([host(next, LOGS)]);
    // `life`: the thread on screen is the one that was read, whatever has the id since.
    expect([panel.target?.name, panel.target?.life, panel.life(deploy)]).toEqual(["deploy", 0, 2]);
    // Nothing is done under its id: that is the next one's, whose button opens its chat.
    panel.togglePin();
    expect([panel.pin, panel.showing(deploy)]).toEqual([null, false]);
    panel.toggle({ ...deploy, name: "payroll" });
    expect([panel.open, panel.target?.name, panel.target?.life, panel.showing(deploy)]).toEqual([true, "payroll", undefined, true]);
  });

  it("[TC-PDCOORD-256] opened after its end was reported, it goes: nothing says whose the id was", () => {
    const panel = new ChatPanel();
    panel.follow(other);
    for (const report of [host(DEPLOY, LOGS), host(LOGS)]) panel.reported([report]);
    panel.show(deploy);
    panel.reported([host(PAYROLL, LOGS)]);
    expect([panel.target?.name, panel.life(deploy)]).toEqual(["logs", 1]);
  });

  it("[TC-PDCOORD-256] one that ended is let go with its thread: read again, its id would answer for the next one", () => {
    const panel = new ChatPanel();
    panel.follow(other);
    panel.reported([host(DEPLOY, LOGS)]);
    panel.show(deploy);
    panel.drawn(false);
    expect(panel.target?.name).toBe("deploy");
    panel.reported([host(PAYROLL, LOGS)]);
    panel.drawn(true);
    expect(panel.target?.name).toBe("deploy");
    panel.drawn(false);
    expect(panel.target?.name).toBe("logs");
  });

  it("[TC-PDCOORD-205] a notice about a note turns the box to a note, and a draft keeps its own way", () => {
    const panel = new ChatPanel();
    panel.noteFirst(deploy);
    const box = new ComposerState(panel.drafts, "h1/tmux/$2");
    panel.composers.set("h1/tmux/$2", box);
    expect(box.to).toBe("note");
    box.choose("ai");
    panel.noteFirst(deploy);
    expect(box.to).toBe("note");
    box.choose("ai");
    box.write("for the AI", "ai");
    panel.noteFirst(deploy);
    expect([box.to, box.text]).toEqual(["ai", "for the AI"]);
    // The same for a session whose box was not drawn yet.
    panel.drafts.set("h1/tmux/$7", { text: "for the AI", to: "ai" });
    panel.noteFirst(other);
    expect(panel.drafts.get("h1/tmux/$7")).toEqual({ text: "for the AI", to: "ai" });
  });

  it("[TC-PDCOORD-256] a session its host left out of one report is the same session", () => {
    const panel = new ChatPanel();
    panel.show(deploy);
    for (const report of [host(DEPLOY), host(LOGS), host(DEPLOY)]) panel.reported([report]);
    expect([panel.target?.name, panel.life(deploy)]).toEqual(["deploy", 0]);
  });

  it("[TC-PDCOORD-256] a pane saved with an id that is another session's names the one that would get the text", () => {
    const slot = { hostId: "h1", backend: "tmux" as const, tmuxId: "$2", session: "deploy", label: "my deploy" };
    expect(paneTarget(slot, "build-01", "shell", host(PAYROLL).sessions)?.name).toBe("payroll");
    expect(paneTarget(slot, "build-01", "shell", host(DEPLOY).sessions)?.name).toBe("my deploy");
    expect(paneTarget(slot, "build-01", "shell", [{ ...host(PAYROLL).sessions[0]!, previousNames: ["deploy"] }])?.name).toBe("my deploy");
  });

  it("[TC-PDCOORD-263] [TC-PDCOORD-256] what was written after it ended is not in the next one's box", () => {
    const key = "h1/tmux/$2";
    const write = (panel: ChatPanel): ComposerState => {
      const box = new ComposerState(panel.drafts, key);
      panel.composers.set(key, box);
      box.write("for the one before", "note");
      return box;
    };
    const kept = (panel: ChatPanel, box: ComposerState) => [panel.drafts.get(key)?.text, panel.composers.get(key)?.text, box.text, panel.life(deploy)];

    const panel = new ChatPanel();
    panel.show(deploy);
    for (const report of [host(DEPLOY), host(LOGS)]) panel.reported([report]);
    const box = write(panel);
    panel.reported([host(LOGS)]);
    expect(kept(panel, box)).toEqual(["for the one before", "for the one before", "for the one before", 0]);
    panel.reported([host(PAYROLL, LOGS)]);
    expect(kept(panel, box)).toEqual([undefined, undefined, "", 1]);

    // Only left out of one report: it is the same session, and keeps what was written meanwhile.
    const same = new ChatPanel();
    for (const report of [host(DEPLOY), host(LOGS)]) same.reported([report]);
    const mine = write(same);
    same.reported([host(DEPLOY)]);
    expect(kept(same, mine)).toEqual(["for the one before", "for the one before", "for the one before", 0]);

    // One pinned on an earlier visit, whose end this window never saw.
    const saw = new ChatPanel();
    saw.place = saved(pin({ createdAt: 100 }));
    saw.reported([host(LOGS)]);
    const pinned = write(saw);
    saw.reported([host(PAYROLL)]);
    expect(kept(saw, pinned)).toEqual([undefined, undefined, "", 1]);
  });

  it("[TC-PDCOORD-321] what was in the box as it ended is there to read, by its ended name too, and never in a box to send from", () => {
    const key = "h1/tmux/$2";
    const written = (): [ChatPanel, ComposerState] => {
      const panel = new ChatPanel();
      panel.show(deploy);
      panel.reported([host(DEPLOY)]);
      const box = new ComposerState(panel.drafts, key);
      panel.composers.set(key, box);
      box.write("for the one before", "note");
      panel.reported([host(LOGS)]);
      return [panel, box];
    };
    const [panel, box] = written();
    expect([panel.composers.get(key)?.left, box.text, box.to, panel.drafts.get(key)]).toEqual(["for the one before", "", null, undefined]);
    panel.reported([host(PAYROLL)]);
    // The one on screen keeps it; the next session's box is another one.
    expect([box.left, panel.composers.get(key)]).toEqual(["for the one before", undefined]);
    expect(new ComposerState(panel.drafts, key).left).toBe("");

    // So does a result that says it did not go everywhere.
    const [sent, sender] = written();
    sender.batches = [{ running: false, failed: 1 } as never];
    sender.left = "";
    sent.reported([host(PAYROLL)]);
    expect([sent.target?.life, sent.boxOf(sent.target!) === sender]).toEqual([0, true]);

    // The page of every chat names the session by its end from then on.
    const [page] = written();
    page.endedAs(key, `${key}@2026-12-25T10:00:00.000Z`);
    expect([page.composers.get(key), page.composers.get(`${key}@2026-12-25T10:00:00.000Z`)?.left]).toEqual([undefined, "for the one before"]);
  });

  it("[TC-PDCOORD-321] what went after all is not among what was left", async () => {
    let arrive = (): void => undefined;
    const box = new ComposerState(new Map(), "k", { note: () => new Promise<void>((done) => (arrive = done)) } as never);
    box.write("on its way", "note");
    const sent = box.sendNote({ hostId: "h1", backend: "tmux", tmuxId: "$2" }, () => "no");
    box.forget();
    expect(box.left).toBe("on its way");
    arrive();
    await sent;
    expect([box.left, box.text]).toEqual(["", ""]);
  });

  it("[TC-PDCOORD-262] an open panel keeps its session while no pane has the focus", () => {
    const panel = new ChatPanel();
    panel.follow(deploy);
    panel.openHere();
    panel.follow(null, false);
    expect(panel.target?.name).toBe("deploy");
    // A pane in focus without a stable id has no chat, and says so.
    panel.follow(null);
    expect(panel.target).toBeNull();
  });
});
