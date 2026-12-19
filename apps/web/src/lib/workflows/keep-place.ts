/**
 * Keeps what a person is reading where it is on the screen while the page around it changes.
 *
 * ⚠ THE PAGE DOES THIS ITSELF, AND TURNS THE BROWSER'S OWN SCROLL ANCHORING OFF (`overflow-anchor: none` on the
 * scroller): Safari has had none, Chrome's does nothing at the top of a page, and two that correct at once move it twice.
 */
import { tick } from "svelte";

/** The room under the page's content that a held place needs, in the scroller's own style (`keepPlace`). */
export const SLACK = "--keep-slack";

/**
 * Makes a change and scrolls by what it moved `held`, so that stays where it was. Nothing is scrolled without one.
 * ⚠ A LONG DETAIL THAT CLOSES NEAR THE END LEAVES A PAGE TOO SHORT TO SCROLL THAT FAR, and the pressed line would drop
 * away from the finger. The scroller then gets the missing room under its content, and loses it when it is not needed.
 * ⚠ AN OPEN LINE STICKS TO THE TOP, AND THERE IT SAYS WHERE IT STUCK, NOT WHERE IT LIES. `held` is asked where it is
 * seen; after the change, the item it is the first line of is asked where it lies.
 */
export async function keepPlace(scroller: HTMLElement | null, held: Element | null, change: () => void): Promise<void> {
  const before = held?.getBoundingClientRect().top;
  change();
  if (!scroller || !held || before === undefined) return;
  await tick();
  if (!held.isConnected) return;
  const slack = Number.parseFloat(scroller.style.getPropertyValue(SLACK)) || 0;
  const wanted = scroller.scrollTop + (held.closest("li") ?? held).getBoundingClientRect().top - before;
  const missing = Math.max(0, Math.ceil(wanted - (scroller.scrollHeight - slack - scroller.clientHeight)));
  scroller.style.setProperty(SLACK, `${missing}px`);
  scroller.scrollTop = wanted;
}

/**
 * What to hold while the run's page reads the run again: the open line where it is in sight, else the first of `places`
 * in sight once the page is scrolled. Null at the top with nothing open: there, what is new above belongs in sight.
 */
export function heldPlace(scroller: HTMLElement | null, open: string, places: string): Element | null {
  if (!scroller) return null;
  const view = scroller.getBoundingClientRect();
  const inSight = (element: Element): boolean => {
    const box = element.getBoundingClientRect();
    return box.height > 0 && box.bottom > view.top && box.top < view.bottom;
  };
  const line = scroller.querySelector(open);
  if (line && inSight(line)) return line;
  return scroller.scrollTop > 0 ? ([...scroller.querySelectorAll(places)].find(inSight) ?? null) : null;
}

/**
 * Brings a line or a panel into sight by the smallest scroll: whole where it fits, else from its top.
 * ⚠ NOT `scrollIntoView`: that also scrolls what is around the scroller, and a phone's page then stands a little off.
 */
export function bringIntoSight(scroller: HTMLElement | null, element: Element | null): void {
  if (!scroller || !element) return;
  const view = scroller.getBoundingClientRect();
  const box = element.getBoundingClientRect();
  if (box.top < view.top || box.height > view.height) scroller.scrollTop += box.top - view.top;
  else if (box.bottom > view.bottom) scroller.scrollTop += box.bottom - view.bottom;
}
