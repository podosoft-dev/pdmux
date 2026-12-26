import { untrack } from "svelte";
import { SvelteMap } from "svelte/reactivity";
import type { ChatPin } from "@pdmux/core";
import type { HostView } from "#lib/dashboard/types.js";
import { SESSIONS_MAX } from "#lib/notes/notes-model.js";
import type { SessionNudge } from "#lib/notes/session-nudge.svelte.js";
import type { ComposerState } from "./composer-state.svelte";
import { chatKey, chatRef, pinOf, runs } from "./model";
import type { ChatTarget } from "./types";

/** Where a screen keeps the panel's state for the next visit: the saved layout, for the terminals on a wide screen. */
export interface PanelPlace {
  readonly open: boolean;
  readonly pin: ChatPin | null;
  setOpen(open: boolean): void;
  setPin(pin: ChatPin | null): void;
}

/** A session as its host's last report had it. */
interface Ran {
  born: number | undefined;
  name: string;
}

/** What a person wrote and has not sent, and who it is for. One text: turning from the AI to a note keeps it. */
export interface ChatDraft {
  text: string;
  /** Null until the person chose: the AI when it can be written to, else a note. */
  to: "ai" | "note" | null;
}

/**
 * The one chat panel of a window: whether it is open and whose messages it shows.
 *
 * It follows the pane in focus. A press on another session's button, preview or notice shows that one
 * until the focus moves; a pin keeps one session whatever has the focus, also after that session ended.
 *
 * ⚠ OPEN IS KEPT IN THE LAYOUT ONLY WHERE THE PANEL HAS A COLUMN. On a phone it is a sheet over the
 * terminal, and beside a page that is not the terminals it belongs to that visit: saved there, the
 * next start of the terminals would open with a panel nobody asked for.
 */
export class ChatPanel {
  /** The layout's part, or null where nothing is kept. The shell sets it as the screen changes. */
  place = $state.raw<PanelPlace | null>(null);
  private visiting = $state(false);
  private visitingPin = $state.raw<ChatPin | null>(null);
  private followed = $state.raw<ChatTarget | null>(null);
  private chosen = $state.raw<ChatTarget | null>(null);
  /** It was opened after its session had ended, so nothing says whose id that was. */
  private late = false;
  /**
   * The one opened was pinned as its session ended, and stays whatever has the focus. ⚠ NOT A PIN: a pin is saved
   * by an id, which is used again.
   */
  private stays = $state(false);

  /** By `chatKey`: closing the panel, or turning it to another session, takes nothing away. */
  readonly drafts = new Map<string, ChatDraft>();
  /** The requests to read notes still on their way, by `chatKey`. */
  readonly asking = new Map<string, SessionNudge>();
  /** Each box's send on its way and its outcome, by `chatKey`. */
  readonly composers = new Map<string, ComposerState>();
  /** What each host ran at its last report while online, by `chatKey`. */
  private readonly ran = new Map<string, ReadonlyMap<string, Ran>>();
  /** The sessions that ended here, until their id is reported again. */
  private readonly over = new Map<string, Ran>();
  /** How often an id has come to name another session (`life`). */
  private readonly lives = new SvelteMap<string, number>();
  /** The pin without a creation time whose name was compared with its host's report, or that was set here. */
  private namedPin = "";

  readonly open = $derived(this.place ? this.place.open : this.visiting);
  readonly pin = $derived(this.place ? this.place.pin : this.visitingPin);
  /** One session stays here, running or ended, until the person says otherwise. */
  readonly pinned = $derived(this.pin !== null || (this.stays && this.chosen !== null));
  readonly target = $derived<ChatTarget | null>(this.held() ?? this.chosen ?? this.followed);

  /**
   * The pane in focus shows this session now (null: one without a stable id). With no pane in focus an open
   * panel stays with its session: somebody may be writing in it.
   */
  follow(target: ChatTarget | null, paneInFocus = true): void {
    if (!target && !paneInFocus && this.open) return;
    const same = target && this.followed ? chatKey(target) === chatKey(this.followed) : target === this.followed;
    this.followed = target;
    if (!same && !this.stays) this.chosen = null;
  }

  /** Opens the panel on this session. A pinned panel stays pinned, to the session asked for now. */
  show(target: ChatTarget): void {
    const key = chatKey(target);
    const ended = this.over.has(key);
    const staying = this.stays && !this.pin ? this.chosen : null;
    if (staying && staying.life === undefined && ended && chatKey(staying) === key) return this.setOpen(true);
    if (staying || (this.pin && key !== chatKey(this.pin))) this.setPin(runs(target) && !ended ? this.pinFor(target) : null);
    this.chosen = target;
    this.stays = false;
    this.late = ended;
    this.setOpen(true);
  }

  /** A notice was about a note: the box is for one, unless something is written there already. */
  noteFirst(target: ChatTarget): void {
    const key = chatKey(target);
    const box = this.composers.get(key);
    if (box) {
      if (!box.text) box.choose("note");
    } else if (!this.drafts.get(key)?.text) this.drafts.set(key, { text: "", to: "note" });
  }

  /** A pane's own button: closes the panel when it shows that session already. */
  toggle(target: ChatTarget): void {
    if (this.showing(target)) this.close();
    else this.show(target);
  }

  showing(ref: Parameters<typeof chatKey>[0]): boolean {
    return this.open && this.target !== null && this.target.life === undefined && chatKey(this.target) === chatKey(ref);
  }

  openHere(): void {
    this.setOpen(true);
  }

  /**
   * The frame says whether the target is on screen. One whose id is another's by now (`ChatTarget.life`) goes with
   * its thread: read once more, the id would answer for the next session.
   */
  drawn(on: boolean): void {
    if (this.chosen?.life !== undefined && !(on && this.target === this.chosen)) this.chosen = null;
  }

  close(): void {
    this.chosen = null;
    this.setOpen(false);
  }

  togglePin(): void {
    if (this.pin) this.setPin(null);
    else if (this.pinned) this.chosen = null;
    else if (this.target && runs(this.target)) this.setPin(this.pinFor(this.target));
  }

  /**
   * What the hosts run now. A session that is gone, or whose id names a session created at another time,
   * takes what was kept for it along.
   *
   * ⚠ A TMUX ID IS USED AGAIN. A draft kept past its session would be the next one's, and sent to the AI it
   * would be typed into a terminal it was never written for.
   */
  reported(hosts: readonly Pick<HostView, "id" | "online" | "sessions">[]): void {
    for (const host of hosts) {
      if (!host.online || !host.sessions || host.sessions.length >= SESSIONS_MAX) continue;
      const now = new Map<string, Ran>();
      for (const session of host.sessions) {
        const ref = chatRef({ ...session, hostId: host.id });
        if (ref) now.set(chatKey(ref), { born: session.createdAt, name: session.name });
      }
      const pin = this.pin;
      untrack(() => {
        this.compare(host.id, now);
        if (pin?.hostId === host.id && this.pin === pin) this.checkPin(pin, now);
      });
    }
  }

  /** Another number once the id names another session: a view made for the one before starts anew. */
  life(ref: Parameters<typeof chatKey>[0]): number {
    return this.lives.get(chatKey(ref)) ?? 0;
  }

  private compare(hostId: string, now: Map<string, Ran>): void {
    // A native session can be missing only because its engine did not answer this once.
    const natives = [...now.keys()].some((key) => key.startsWith(`${hostId}/native/`));
    for (const [key, was] of this.ran.get(hostId) ?? []) {
      const is = now.get(key);
      if (!is) {
        if (key.startsWith(`${hostId}/native/`) && !natives) now.set(key, was);
        else {
          this.ended(key);
          this.over.set(key, was);
        }
      } else if (is.born === undefined) now.set(key, { ...is, born: was.born });
      else if (was.born !== undefined && is.born !== was.born) this.replaced(key);
    }
    for (const [key, is] of now) {
      const was = this.over.get(key);
      if (!was) continue;
      this.over.delete(key);
      if (was.born === undefined || was.born !== is.born) this.replaced(key);
    }
    this.ran.set(hostId, now);
  }

  /** A pin kept from an earlier visit may name an id that is another session's by now. */
  private checkPin(pin: ChatPin, now: ReadonlyMap<string, Ran>): void {
    const key = chatKey(pin);
    const is = now.get(key);
    if (!is) {
      if (this.over.has(key)) this.outlive(true);
    } else if (pin.createdAt !== undefined) {
      if (is.born !== undefined && is.born !== pin.createdAt) this.never(key);
    } else if (this.namedPin !== `${key} ${pin.name}` && is.name !== pin.name) this.never(key);
    else {
      this.namedPin = `${key} ${pin.name}`;
      if (is.born !== undefined) this.setPin({ ...pin, createdAt: is.born });
    }
  }

  private pinFor(target: ChatTarget): ChatPin {
    const key = chatKey(target);
    const born = this.ran.get(target.hostId)?.get(key)?.born;
    this.namedPin = `${key} ${target.name}`;
    return { ...pinOf(target), ...(born === undefined ? {} : { createdAt: born }) };
  }

  /** The id names another session now. ⚠ ALSO WHAT WAS WRITTEN AFTER THE ONE BEFORE HAD ENDED is not for this one. */
  private replaced(key: string): void {
    this.forget(key);
    // Who reads the end of the session before stays with it.
    if (this.chosen && chatKey(this.chosen) === key) this.chosen = this.late ? null : { life: this.life(this.chosen), ...this.chosen };
    this.lives.set(key, (this.lives.get(key) ?? 0) + 1);
  }

  /** The pinned session ended before this window heard of it: all that its id can show is the next one's. */
  private never(key: string): void {
    this.setPin(null);
    this.replaced(key);
  }

  private forget(key: string): void {
    this.ended(key);
    this.composers.delete(key);
  }

  /** The box is emptied, and keeps what was in it to be read (`ComposerState.left`). */
  private ended(key: string): void {
    this.composers.get(key)?.forget();
    this.drafts.delete(key);
    this.asking.delete(key);
    if (this.pin && chatKey(this.pin) === key) this.outlive(false);
  }

  /** The pinned session ended: its chat is the opened one from now on, and stays. In a closed panel there is none to stay. */
  private outlive(late: boolean): void {
    if (this.open) {
      this.chosen = this.held();
      this.stays = true;
      this.late = late;
    }
    this.setPin(null);
  }

  /** The page of every chat names a session by its end once it ended: its box goes along, for what was left in it. */
  endedAs(key: string, now: string): void {
    const box = this.composers.get(key);
    if (!box) return;
    box.forget();
    this.composers.delete(key);
    this.composers.set(now, box);
  }

  /** The screen this visit's panel lay on is gone (`place` is untouched). */
  leave(): void {
    this.visiting = false;
    this.visitingPin = null;
    this.chosen = null;
  }

  /** The pinned session; with the names the last press or the focus knows, as the pin's may be old. */
  private held(): ChatTarget | null {
    const pin = this.pin;
    if (!pin) return null;
    const known = [this.chosen, this.followed].find((target) => target && runs(target) && chatKey(target) === chatKey(pin));
    return known ?? { ...pin, host: null };
  }

  private setOpen(open: boolean): void {
    if (this.place) this.place.setOpen(open);
    else this.visiting = open;
  }

  private setPin(pin: ChatPin | null): void {
    if (this.place) this.place.setPin(pin);
    else this.visitingPin = pin;
  }
}
