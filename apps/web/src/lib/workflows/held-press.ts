/**
 * Whether a finger or the main mouse button is down on a graph. The view must not be moved under a press: let go
 * over another card, the press picks nothing at all (a click belongs to what was under it both times).
 *
 * ⚠ A PRESS CAN END WITHOUT `pointerup` (a system menu, a window that lost the pointer). A move with no button down
 * says the same, so a graph cannot stay held for good.
 */
export interface HeldPress {
  /** Whether a press is under way, its click not yet delivered included. */
  down: () => boolean;
  /** Resolves at once with nothing pressed, else once the press is over and its click was delivered. */
  over: () => Promise<void>;
  stop: () => void;
}

/** The click comes after the pointer was let go, in a task of its own on a touch screen. */
const CLICK_MS = 50;

export function watchPress(area: HTMLElement, onPress: () => void = () => {}): HeldPress {
  let held = false;
  let ending: ReturnType<typeof setTimeout> | undefined;
  let waiting: (() => void)[] = [];
  const press = (event: PointerEvent): void => {
    if (event.button !== 0 || !event.isPrimary) return;
    clearTimeout(ending);
    ending = undefined;
    held = true;
    onPress();
  };
  const release = (event: PointerEvent): void => {
    if (!held || !event.isPrimary || ending !== undefined) return;
    ending = setTimeout(() => {
      ending = undefined;
      held = false;
      const told = waiting;
      waiting = [];
      for (const tell of told) tell();
    }, CLICK_MS);
  };
  const moved = (event: PointerEvent): void => {
    if (event.buttons === 0) release(event);
  };
  // Seen first: the graph's library stops some of these events.
  const first = { capture: true } as const;
  area.addEventListener("pointerdown", press, first);
  window.addEventListener("pointerup", release, first);
  window.addEventListener("pointercancel", release, first);
  window.addEventListener("pointermove", moved, first);
  return {
    down: () => held,
    over: () => (held ? new Promise((resolve) => waiting.push(resolve)) : Promise.resolve()),
    stop: () => {
      clearTimeout(ending);
      waiting = [];
      area.removeEventListener("pointerdown", press, first);
      window.removeEventListener("pointerup", release, first);
      window.removeEventListener("pointercancel", release, first);
      window.removeEventListener("pointermove", moved, first);
    },
  };
}
