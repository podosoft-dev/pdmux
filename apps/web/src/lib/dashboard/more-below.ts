/**
 * "There is more below" for a scroll region that ends mid-row (TC-PDWEB-069).
 *
 * ⚠ A CLIPPED ROW READS AS THE END OF THE LIST (2026-12-10). On a short phone column the host panel
 * gives way first, and both its body and the host list above it ended mid-row (the swap line cut
 * in half at 320×568; the agent line and the first session row at 390×664) with nothing to say
 * either scrolls. While more is below, the region's last 1.5rem fades out; scrolled to the end, or
 * with nothing hidden, it does not.
 *
 * One rule for every such region: `watchMoreBelow` keeps `data-pdmux-clipped` on the element, and
 * `MORE_BELOW` is the class that fades it.
 */
export const MORE_BELOW = "data-[pdmux-clipped]:[mask-image:linear-gradient(to_bottom,#000_calc(100%_-_1.5rem),transparent)]";

/** Keeps `data-pdmux-clipped` on `element` while it has more below its fold; returns the cleanup. */
export function watchMoreBelow(element: HTMLElement): () => void {
  const measure = (): void => {
    element.toggleAttribute("data-pdmux-clipped", element.scrollHeight - element.clientHeight - element.scrollTop > 1);
  };
  // The region's own box (the panel above or below it resizes) and its children's (a row unfolds).
  const observer = new ResizeObserver(measure);
  observer.observe(element);
  for (const child of element.children) observer.observe(child);
  element.addEventListener("scroll", measure, { passive: true });
  measure();
  return () => {
    observer.disconnect();
    element.removeEventListener("scroll", measure);
    element.removeAttribute("data-pdmux-clipped");
  };
}
