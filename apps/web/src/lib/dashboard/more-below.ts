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
