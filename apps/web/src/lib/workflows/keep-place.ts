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
  // A box somebody reads is inside an item and never sticks: it lies where it is seen.
  const lies = held.tagName === "PRE" || (held as HTMLElement).dataset?.scrollBox !== undefined ? held : (held.closest("li") ?? held);
  const wanted = scroller.scrollTop + lies.getBoundingClientRect().top - before;
  // `scrollHeight` never says less than the view, so a page shorter than that is measured with a view's height under it.
  const view = scroller.clientHeight;
  scroller.style.setProperty(SLACK, `${view}px`);
  const content = scroller.scrollHeight - view;
  scroller.style.setProperty(SLACK, `${Math.max(0, Math.ceil(wanted + view - content))}px`);
  scroller.scrollTop = wanted;
}

/** The box of a command's output, or of a conversation, that somebody scrolled up in to read; null where every box stands at its end. */
export function readBox(within: Element | null): Element | null {
  return [...(within?.querySelectorAll("pre, [data-scroll-box]") ?? [])].find((box) => box.scrollHeight - box.scrollTop - box.clientHeight >= 2) ?? null;
}

/** The lines of a box that are in sight, each with how far below the box's top it is. */
export function linesInSight(box: HTMLElement | null): Array<readonly [line: Element, below: number]> {
  if (!box) return [];
  const view = box.getBoundingClientRect();
  return [...box.querySelectorAll("li")].flatMap((line) => {
    const { top, bottom } = line.getBoundingClientRect();
    return bottom > view.top && top < view.bottom ? [[line, top - view.top] as const] : [];
  });
}

/**
 * Scrolls a box by what moved the lines that were in sight, so that what is read stays where it is. The first that is still there
 * counts: a line can become one with another. ⚠ THE BOX IS TOUCHED ONLY WHEN THEY MOVED: a scroll that is set stops a finger's own.
 */
export function holdLines(box: HTMLElement | null, seen: ReturnType<typeof linesInSight>): void {
  const held = seen.find(([line]) => line.isConnected);
  if (!box || !held) return;
  const moved = held[0].getBoundingClientRect().top - box.getBoundingClientRect().top - held[1];
  if (moved !== 0) box.scrollTop += moved;
}

function seenIn(scroller: HTMLElement, element: Element): boolean {
  const view = scroller.getBoundingClientRect();
  const box = element.getBoundingClientRect();
  return box.height > 0 && box.bottom > view.top && box.top < view.bottom;
}

/**
 * The page's clock, a change every second: a time that gets longer ("59 s", "1 min 00 s") can wrap the line above a box somebody reads.
 * ⚠ THE SCROLLER IS TOUCHED ONLY WHEN THE BOX MOVED: a scroll set every second stops a finger's own.
 */
export async function holdClock(scroller: HTMLElement | null, change: () => void): Promise<void> {
  const box = readBox(scroller);
  const held = scroller && box && seenIn(scroller, box) ? box : null;
  const before = held?.getBoundingClientRect().top;
  change();
  if (!scroller || !held || before === undefined) return;
  await tick();
  const moved = held.isConnected ? held.getBoundingClientRect().top - before : 0;
  if (moved !== 0) scroller.scrollTop += moved;
}

/**
 * What to hold while the run's page reads the run again: a box of output somebody reads and the open line, each where it
 * is in sight, else the first of `places` in sight once the page is scrolled. Null at the top with nothing open: there, what is new above belongs in sight.
 */
export function heldPlace(scroller: HTMLElement | null, open: string, places: string): Element | null {
  if (!scroller) return null;
  const inSight = (element: Element): boolean => seenIn(scroller, element);
  const box = readBox(scroller);
  if (box && inSight(box)) return box;
  const line = scroller.querySelector(open);
  if (line && inSight(line)) return line;
  return scroller.scrollTop > 0 ? ([...scroller.querySelectorAll(places)].find(inSight) ?? null) : null;
}

/** A change on the run page, made around what the person there reads. */
export function holdRun(scroller: HTMLElement | null, change: () => void): Promise<void> {
  return keepPlace(scroller, heldPlace(scroller, '[data-testid="workflow-timeline-open"]', "[data-step-id]"), change);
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
