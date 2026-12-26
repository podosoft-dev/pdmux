import { SvelteMap } from "svelte/reactivity";
import type { Arrival, ChatInbox } from "./chat-inbox.svelte";
import { mergePreview, type Preview } from "./notice-model";

/** How long a preview stays. An ask stays until it is answered, closed, or the panel shows the session. */
export const PREVIEW_MS = 6_000;

interface Clock {
  timer: ReturnType<typeof setTimeout> | null;
  /** Reasons that hold the card: the pointer over it, the focus in it. */
  held: Set<"pointer" | "focus">;
}

/**
 * The previews over the panes of a window, one per session (by `chatKey`). The time starts only while
 * the page is visible, and starts over when the pointer or the focus leaves the card.
 */
export class PanePreviews {
  private readonly cards = new SvelteMap<string, Preview>();
  private readonly clocks = new Map<string, Clock>();
  private listening = false;
  /** The panes that can draw a card, by `chatKey`: `TerminalPane` leaves the card out of a pane too small for one. */
  private readonly drawing = new Map<string, number>();

  constructor(private readonly visible: () => boolean = () => document.visibilityState === "visible") {}

  of(key: string): Preview | undefined {
    return this.cards.get(key);
  }

  /** A pane has room for this session's card; returns the way to say it has not any more. */
  offer(key: string): () => void {
    this.drawing.set(key, (this.drawing.get(key) ?? 0) + 1);
    return () => {
      const left = (this.drawing.get(key) ?? 1) - 1;
      if (left > 0) this.drawing.set(key, left);
      else this.drawing.delete(key);
    };
  }

  draws(key: string): boolean {
    return this.drawing.has(key);
  }

  put(key: string, arrival: Arrival): void {
    this.cards.set(key, mergePreview(this.cards.get(key), arrival));
    this.watchVisibility(true);
    this.restart(key);
  }

  hold(key: string, why: "pointer" | "focus"): void {
    const clock = this.clock(key);
    clock.held.add(why);
    this.stop(clock);
  }

  release(key: string, why: "pointer" | "focus"): void {
    const clock = this.clocks.get(key);
    if (!clock) return;
    clock.held.delete(why);
    this.restart(key);
  }

  dismiss(key: string): void {
    const clock = this.clocks.get(key);
    if (clock) this.stop(clock);
    this.clocks.delete(key);
    this.cards.delete(key);
    if (this.cards.size === 0) this.watchVisibility(false);
  }

  /** An ask that was answered, or asked anew, leaves with it. */
  settle(inbox: Pick<ChatInbox, "rows" | "known">): void {
    for (const [key, card] of this.cards) {
      if (card.ask && inbox.known && inbox.rows.get(key)?.waiting?.id !== card.ask.id) this.dismiss(key);
    }
  }

  private clock(key: string): Clock {
    let clock = this.clocks.get(key);
    if (!clock) this.clocks.set(key, (clock = { timer: null, held: new Set() }));
    return clock;
  }

  private stop(clock: Clock): void {
    if (clock.timer !== null) clearTimeout(clock.timer);
    clock.timer = null;
  }

  private restart(key: string): void {
    const clock = this.clock(key);
    this.stop(clock);
    const card = this.cards.get(key);
    if (!card || card.ask || clock.held.size > 0 || !this.visible()) return;
    clock.timer = setTimeout(() => this.dismiss(key), PREVIEW_MS);
  }

  private readonly seenAgain = (): void => {
    for (const key of this.cards.keys()) this.restart(key);
  };

  /** Only while there is a card, so the listener goes with the store. */
  private watchVisibility(on: boolean): void {
    if (this.listening === on || typeof document === "undefined") return;
    this.listening = on;
    if (on) document.addEventListener("visibilitychange", this.seenAgain);
    else document.removeEventListener("visibilitychange", this.seenAgain);
  }
}

const stores = new WeakMap<ChatInbox, PanePreviews>();

/** One store a window: a window has one inbox. */
export function previewsOf(inbox: ChatInbox): PanePreviews {
  let store = stores.get(inbox);
  if (!store) stores.set(inbox, (store = new PanePreviews()));
  return store;
}
