/** A finger that moved this far down the screen pulls what is above into view. */
const PULL = 12;
const UP_KEYS = new Set(["ArrowUp", "PageUp", "Home"]);

/**
 * Calls `up` when the person goes on upwards with the box already at its top. No scroll event says so there, and none
 * ever comes from a thread too short to fill its box. Returns the way to stop.
 */
export function watchUp(box: HTMLElement, up: () => void): () => void {
  const stop = new AbortController();
  const options = { passive: true, signal: stop.signal };
  const atTop = (): boolean => box.scrollTop <= 0;
  let from: number | null = null;
  box.addEventListener("wheel", (event) => {
    if (event.deltaY < 0 && !event.ctrlKey && atTop()) up();
  }, options);
  box.addEventListener("keydown", (event) => {
    if (UP_KEYS.has(event.key) && event.target === box && atTop()) up();
  }, options);
  box.addEventListener("touchstart", (event) => {
    from = event.touches.length === 1 && atTop() ? event.touches[0]!.clientY : null;
  }, options);
  box.addEventListener("touchmove", (event) => {
    if (from === null || !atTop() || event.touches[0]!.clientY - from < PULL) return;
    from = null;
    up();
  }, options);
  return () => stop.abort();
}
