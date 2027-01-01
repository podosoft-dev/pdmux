/**
 * What a program in a terminal copied (OSC 52) reaches this browser's clipboard only when the pane
 * was used here lately, and a browser that refuses the write leaves the person a button, not silence.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import en from "../src/lib/i18n/catalogs/app/en.json";
import ko from "../src/lib/i18n/catalogs/app/ko.json";
import type { Messages } from "$lib/i18n/messages";
import { programCopy } from "$lib/dashboard/terminal-clipboard";
import { TerminalRelay, type RelaySocket } from "$lib/dashboard/terminal-relay";
import { SlotWire } from "./slot-wire";

interface Shown { text: string; id: string; action: { label: string; onClick: () => void } }
const toasts = vi.hoisted(() => ({ shown: [] as unknown[], dismissed: [] as unknown[] }));
vi.mock("svelte-sonner", () => ({
  toast: {
    warning: (text: string, options: object) => { toasts.shown.push({ text, ...options }); },
    dismiss: (id: unknown) => { toasts.dismissed.push(id); },
  },
}));

class Socket implements RelaySocket {
  private readonly wire = new SlotWire();
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  send(data: string): void { this.wire.fromPage(data); }
  close(): void { this.readyState = 3; }
  accept(): void { this.readyState = 1; this.onopen?.(); }
  deliver(frame: unknown): void { this.onmessage?.(this.wire.toPage(frame)); }
}

function pane() {
  const socket = new Socket();
  const copies: string[] = [];
  const clock = { now: 1_000_000 };
  const relay = new TerminalRelay({
    url: "ws://test/terminal/ws",
    createSocket: () => socket,
    schedule: () => 0,
    cancel: () => undefined,
    now: () => clock.now,
    onClipboard: (text) => copies.push(text),
  });
  const open = (slotId: string) => relay.open({ slotId, hostId: "h1", kind: "session", session: slotId, backend: "native", intent: "attach", cols: 80, rows: 24 });
  const first = open("s1");
  const second = open("s2");
  socket.accept();
  for (const termId of ["s1", "s2"]) socket.deliver({ type: "ready", termId, pid: 1 });
  return { first, second, copies, clock, copied: (termId: string, text: string) => socket.deliver({ type: "clipboard", termId, text }) };
}

describe("[TC-PDWEB-486] a copied text is taken only for a pane used here in the last ten seconds", () => {
  it.each([
    ["typing", "x"],
    ["releasing the mouse button", "\u001b[<0;5;5m"],
  ])("after %s, until ten seconds have passed", (_name, data) => {
    const at = pane();
    at.first.send(data);
    at.clock.now += 10_000;
    at.copied("s1", "in time");
    expect(at.copies).toEqual(["in time"]);
    at.clock.now += 1;
    at.copied("s1", "too late");
    expect(at.copies).toEqual(["in time"]);
  });

  it("not for a pane nobody used, though the pane next to it was", () => {
    const at = pane();
    at.copied("s1", "no input yet");
    at.second.send("x");
    at.copied("s1", "the other pane");
    expect(at.copies).toEqual([]);
    at.copied("s2", "this pane");
    expect(at.copies).toEqual(["this pane"]);
  });

  // A host decides when a terminal sends these, so none of them may make an idle screen a used one.
  it.each<[string, string, "wheel"?]>([
    ["scrolling", "\u001b[<65;5;5M", "wheel"],
    ["gaining the focus", "\u001b[I"],
    ["losing the focus", "\u001b[O"],
    ["a pointer passing over", "\u001b[<35;5;5M"],
    ["a pointer passing over with Shift", "\u001b[<39;5;5M"],
    ["the answer to a device attributes query", "\u001b[?1;2c"],
    ["the answer to a cursor query", "\u001b[12;40R"],
    ["the answer to a colour query", "\u001b]11;rgb:2b2b/2b2b/2b2b\u001b\\"],
  ])("not after %s alone, and it does not prolong an earlier use", (_name, data, source) => {
    const at = pane();
    at.first.send(data, source);
    at.copied("s1", "idle");
    expect(at.copies).toEqual([]);
    at.first.send("x");
    at.clock.now += 10_001;
    at.first.send(data, source);
    at.copied("s1", "used long ago");
    expect(at.copies).toEqual([]);
  });

  it("not from a malformed frame", () => {
    const at = pane();
    at.first.send("x");
    at.copied("s1", "");
    at.copied("s1", "x".repeat(262_145));
    expect(at.copies).toEqual([]);
  });
});

describe("[TC-PDWEB-487] a write the browser refuses leaves a notice with a button", () => {
  const words = (): Messages => en as unknown as Messages;
  const shown = (): Shown[] => toasts.shown as Shown[];
  beforeEach(() => { toasts.shown.length = 0; toasts.dismissed.length = 0; });

  it("writes the text as it came and says nothing when that works", async () => {
    const write = vi.fn().mockResolvedValue(true);
    await programCopy(words, write)("two\nlines \u{1F389}");
    expect(write).toHaveBeenCalledExactlyOnceWith("two\nlines \u{1F389}");
    expect(shown()).toEqual([]);
  });

  it("offers the same text again in the press itself, and the notice never holds the text", async () => {
    const write = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    await programCopy(words, write)("copied-secret");
    expect(shown()).toHaveLength(1);
    expect(shown()[0]).toMatchObject({ text: en.pdmux.pane.programCopyRefused, action: { label: en.pdmux.pane.programCopy } });
    expect(JSON.stringify(shown())).not.toContain("copied-secret");
    shown()[0]!.action.onClick();
    // Called before anything is awaited: Safari takes the write only inside the press.
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenLastCalledWith("copied-secret");
    await vi.waitFor(() => expect(toasts.dismissed).toEqual([shown()[0]!.id]));
    expect(shown()).toHaveLength(1);
  });

  it("keeps one notice, for the newest copy, and a copy that works takes it away", async () => {
    const write = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValue(true);
    const copy = programCopy(words, write);
    await copy("first");
    await copy("second");
    expect(new Set(shown().map((one) => one.id)).size).toBe(1);
    shown().at(-1)!.action.onClick();
    expect(write).toHaveBeenLastCalledWith("second");
    await vi.waitFor(() => expect(toasts.dismissed).toHaveLength(1));
  });

  it("does not let an older refusal cover a newer copy that worked", async () => {
    let refuse = (_done: boolean): void => {};
    const write = vi.fn().mockReturnValueOnce(new Promise<boolean>((resolve) => { refuse = resolve; })).mockResolvedValue(true);
    const copy = programCopy(words, write);
    const older = copy("older");
    await copy("newer");
    refuse(false);
    await older;
    expect(shown()).toEqual([]);
  });

  it("is worded in both languages, read when the notice is shown", async () => {
    let locale = en as unknown as Messages;
    const copy = programCopy(() => locale, vi.fn().mockResolvedValue(false));
    locale = ko as unknown as Messages;
    await copy("x");
    expect(shown()[0]).toMatchObject({ text: ko.pdmux.pane.programCopyRefused, action: { label: ko.pdmux.pane.programCopy } });
    expect(ko.pdmux.pane.programCopyRefused).not.toBe(en.pdmux.pane.programCopyRefused);
  });
});
