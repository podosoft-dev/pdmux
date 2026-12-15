/**
 * "There is more" for a row that scrolls sideways (a tab strip on a phone, 2026-12): one line,
 * nothing cut, and the end fades while more is to the right.
 *
 * ⚠ A CLIPPED ROW READS AS THE END OF THE LIST (2026-12-10, first measured on the phone's host
 * column, since removed). `watchMoreAside` keeps `data-pdmux-clipped-end` on the element, and
 * `MORE_ASIDE` is the class that fades it.
 */
export const MORE_ASIDE = "data-[pdmux-clipped-end]:[mask-image:linear-gradient(to_right,#000_calc(100%_-_1.5rem),transparent)]";

/** Keeps `data-pdmux-clipped-end` on `element` while it has more to its right; returns the cleanup. */
export function watchMoreAside(element: HTMLElement): () => void {
  const measure = (): void => {
    element.toggleAttribute("data-pdmux-clipped-end", element.scrollWidth - element.clientWidth - element.scrollLeft > 1);
  };
  const observer = new ResizeObserver(measure);
  observer.observe(element);
  element.addEventListener("scroll", measure, { passive: true });
  measure();
  return () => {
    observer.disconnect();
    element.removeEventListener("scroll", measure);
    element.removeAttribute("data-pdmux-clipped-end");
  };
}

/**
 * The same for a box that scrolls down (the new-workflow questions, 2026-12-15): while more is below,
 * the bottom fades, so a row cut at the edge reads as more to come, not as a broken row.
 */
export const MORE_BELOW = "data-[pdmux-clipped-bottom]:[mask-image:linear-gradient(to_bottom,#000_calc(100%_-_1.5rem),transparent)]";

/**
 * Keeps `data-pdmux-clipped-bottom` on `element` while it has more below; returns the cleanup. The box
 * keeps its size when its content grows (a switch that shows more fields), so its children are watched too.
 */
export function watchMoreBelow(element: HTMLElement): () => void {
  const measure = (): void => {
    element.toggleAttribute("data-pdmux-clipped-bottom", element.scrollHeight - element.clientHeight - element.scrollTop > 1);
  };
  const observer = new ResizeObserver(measure);
  observer.observe(element);
  for (const child of element.children) observer.observe(child);
  element.addEventListener("scroll", measure, { passive: true });
  measure();
  return () => {
    observer.disconnect();
    element.removeEventListener("scroll", measure);
    element.removeAttribute("data-pdmux-clipped-bottom");
  };
}
