import { untrack } from "svelte";
import { SvelteMap } from "svelte/reactivity";
import type { ChatPin } from "@pdmux/core";
import type { HostView } from "#lib/dashboard/types.js";
import { SESSIONS_MAX } from "#lib/notes/notes-model.js";
import type { SessionNudge } from "#lib/notes/session-nudge.svelte.js";
import { ComposerState } from "./composer-state.svelte";
import { chatKey, chatRef, pinOf, runs } from "./model";
import type { Tag } from "./tag-model";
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
  /** Who it is for instead of this session (`tag-model.ts`). */
  tags?: readonly Tag[];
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
  /** The pin that went with its session's end, where it was kept, and what was opened then: for a session that is back. */
  private lost: { pin: ChatPin; place: PanelPlace | null; chosen: ChatTarget | null } | null = null;

  /** By `chatKey`: closing the panel, or turning it to another session, takes nothing away. */
  readonly drafts = new Map<string, ChatDraft>();
  /** The requests to read notes still on their way, by `chatKey`. */
  readonly asking = new Map<string, SessionNudge>();
  /** Each box's send on its way and its outcome, by `chatKey`. */
  readonly composers = new Map<string, ComposerState>();
  /**
   * The boxes of sessions whose id is another's by now, by `chatKey` and `life`: only those with something left in them,
   * at most one for each session, until the page is loaded again.
   */
  private readonly kept = new Map<string, { key: string; life: number; born: number | undefined; box: ComposerState }>();
  /** What each host ran at its last report while online, by `chatKey`. */
  private readonly ran = new Map<string, ReadonlyMap<string, Ran>>();
  /** The sessions that ended here, until their id is reported again. */
  private readonly over = new SvelteMap<string, Ran>();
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
    if (same) return;
    if (!this.stays) this.chosen = null;
    else if (this.lost) this.lost.chosen = null;
  }

  /** Opens the panel on this session. A pinned panel stays pinned, to the session asked for now. */
  show(target: ChatTarget): void {
    const key = chatKey(target);
    const ended = this.over.has(key);
    const staying = this.stays && !this.pin ? this.chosen : null;
    if (staying && staying.life === undefined && ended && chatKey(staying) === key) return this.setOpen(true);
    if (this.lost && key !== chatKey(this.lost.pin)) this.lost = null;
    if (staying || (this.pin && key !== chatKey(this.pin))) this.setPin(runs(target) && !ended ? this.pinFor(target) : null);
    this.chosen = target;
    this.stays = false;
    this.late = ended;
    this.setOpen(true);
  }

  /** The box of this session. ⚠ NEVER THE NEXT ONE'S for a session whose id is another's by now (`ChatTarget.life`). */
  boxOf(target: ChatTarget): ComposerState {
    const key = chatKey(target);
    if (target.life !== undefined) return this.kept.get(`${key} ${target.life}`)?.box ?? new ComposerState(new Map(), key);
    const box = this.composers.get(key) ?? new ComposerState(this.drafts, key);
    this.composers.set(key, box);
    return box;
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
   * its thread: read once more, the id would answer for the next session. One with something left in its box waits for
   * the person, and has only that to show then.
   */
  drawn(on: boolean): void {
    const { chosen } = this;
    if (chosen?.life === undefined || (on && this.target === chosen)) return;
    if (!this.kept.has(`${chatKey(chosen)} ${chosen.life}`)) this.chosen = null;
  }

  close(): void {
    this.chosen = null;
    this.setOpen(false);
  }

  togglePin(): void {
    this.lost = null;
    if (this.pin) this.setPin(null);
    else if (this.pinned) this.chosen = null;
    else if (this.target && runs(this.target)) this.setPin(this.pinFor(this.target));
  }

  /**
   * What the hosts run now. A session that is gone, or whose id names a session created at another time,
   * takes what was kept for it along.
   *
   * ⚠ ONE REPORT WITHOUT IT PROVES NO END: a session ended from this screen that did not end after all is left out for
   * half a minute, and a native one while its engine does not answer. Nothing tells the two apart at that moment and a wait
   * would only delay a real end, so the end is said at once, and the same session gets back what was taken (`back`).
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
        const before = this.ran.get(host.id);
        this.compare(host.id, now);
        if (pin?.hostId === host.id && this.pin === pin) this.checkPin(pin, now, before?.has(chatKey(pin)) === true);
      });
    }
  }

  /** Another number once the id names another session: a view made for the one before starts anew. */
  life(ref: Parameters<typeof chatKey>[0]): number {
    return this.lives.get(chatKey(ref)) ?? 0;
  }

  /** The session that had this id last, once a report left it out; nothing again once its id is reported. */
  past(ref: Parameters<typeof chatKey>[0]): Pick<Ran, "born"> | undefined {
    return this.over.get(chatKey(ref));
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
      else if (was.born !== undefined && is.born !== was.born) this.replaced(key, was.born);
    }
    for (const [key, is] of now) {
      const was = this.over.get(key);
      if (!was) continue;
      this.over.delete(key);
      // A native id is given to no other session; a tmux one is the same session's when both were created at one time.
      if (key.startsWith(`${hostId}/native/`) || (was.born !== undefined && was.born === is.born)) this.back(key);
      else this.replaced(key, was.born);
    }
    this.ran.set(hostId, now);
  }

  /**
   * A pin kept from an earlier visit may name an id that is another session's by now. `known`: this window heard of
   * that one before, so what is under the id is that one's already.
   */
  private checkPin(pin: ChatPin, now: ReadonlyMap<string, Ran>, known: boolean): void {
    const key = chatKey(pin);
    const is = now.get(key);
    if (!is) {
      if (this.over.has(key)) this.outlive(true);
    } else if (pin.createdAt !== undefined) {
      if (is.born !== undefined && is.born !== pin.createdAt) this.never(pin, known);
    } else if (this.namedPin !== `${key} ${pin.name}` && is.name !== pin.name) this.never(pin, known);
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

  /** The session was only missing: its box and its pin are as they were, but for what the person chose since. */
  private back(key: string): void {
    this.composers.get(key)?.back();
    const here = this.chosen !== null && chatKey(this.chosen) === key;
    if (here) this.late = false;
    const { lost } = this;
    if (!lost || chatKey(lost.pin) !== key) return;
    this.lost = null;
    if (here && this.stays) this.chosen = lost.chosen;
    this.stays = false;
    // Another window of the same layout may have saved a pin meanwhile.
    if (lost.place ? lost.place.pin : this.visitingPin) return;
    if (lost.place) lost.place.setPin(lost.pin);
    else this.visitingPin = lost.pin;
  }

  /** The id names another session now. ⚠ ALSO WHAT WAS WRITTEN AFTER THE ONE BEFORE HAD ENDED is not for this one. */
  private replaced(key: string, born: number | undefined): void {
    this.ended(key);
    const life = this.lives.get(key) ?? 0;
    const box = this.composers.get(key);
    this.composers.delete(key);
    if (box?.keeps) this.kept.set(`${key} ${life}`, { key, life, born, box });
    if (this.lost && chatKey(this.lost.pin) === key) this.lost = null;
    // Who reads the end of the session before stays with it, and so does what was left in its box.
    if (this.chosen && chatKey(this.chosen) === key) {
      this.chosen = this.late && !box?.keeps ? null : { life, ...this.chosen };
      this.late = false;
    }
    this.lives.set(key, life + 1);
  }

  /**
   * The pinned session is over, and all that its id can show is the next one's. What was left in its box here is its own
   * still: with that, its chat stays as one that ended.
   */
  private never(pin: ChatPin, known: boolean): void {
    const [key, host] = [chatKey(pin), this.held()?.host ?? null];
    this.setPin(null);
    if (!known) this.replaced(key, pin.createdAt);
    const left = [...this.kept.values()].find((one) => one.key === key && one.born !== undefined && one.born === pin.createdAt);
    if (!left) return;
    this.chosen = { ...pin, host, life: left.life };
    this.stays = true;
    this.late = false;
  }

  /** The box is emptied, and keeps what was in it to be read (`ComposerState.left`). */
  private ended(key: string): void {
    // A box that was never drawn can be for a note already (`noteFirst`), and is so again if the session is back.
    if (this.drafts.has(key) && !this.composers.has(key)) this.composers.set(key, new ComposerState(this.drafts, key));
    this.composers.get(key)?.forget();
    this.drafts.delete(key);
    this.asking.delete(key);
    if (this.pin && chatKey(this.pin) === key) this.outlive(false);
  }

  /**
   * The pinned session ended: its chat is the opened one from now on, and stays. In a closed panel there is none to stay,
   * unless something is left in its box.
   */
  private outlive(late: boolean): void {
    this.lost = this.pin && { pin: this.pin, place: this.place, chosen: this.chosen };
    if (this.open || (this.pin && this.composers.get(chatKey(this.pin))?.keeps)) {
      this.chosen = this.held();
      this.stays = true;
      this.late = late;
    }
    this.setPin(null);
  }

  /**
   * The page of every chat names a session by its end once it ended: its box goes along, for what was left in it.
   * `life`: which of the sessions with this id it is, as the host may have named the next one before the list did.
   */
  endedAs(key: string, now: string, life = this.lives.get(key) ?? 0): void {
    const current = life === (this.lives.get(key) ?? 0);
    const before = `${key} ${life}`;
    const box = current ? this.composers.get(key) : this.kept.get(before)?.box;
    if (!box) return;
    box.forget();
    if (current) this.composers.delete(key);
    else this.kept.delete(before);
    this.composers.set(now, box);
  }

  /** The screen this visit's panel lay on is gone (`place` is untouched). */
  leave(): void {
    this.visiting = false;
    this.visitingPin = null;
    this.chosen = null;
    if (!this.lost?.place) this.lost = null;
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
