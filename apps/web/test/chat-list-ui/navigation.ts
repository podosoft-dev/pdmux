import { onMount } from "svelte";
import { setUrl } from "./page.svelte";

const moved = new Set<() => void>();
/** How long a move is on its way (`window.moveTakes`), and the last one asked for: it alone arrives. */
let asked = 0;
const takes = (): number => (window as unknown as { moveTakes?: number }).moveTakes ?? 0;

export async function goto(href: string, options: { replace?: boolean } = {}): Promise<void> {
  const url = new URL(href, location.href);
  const mine = ++asked;
  if (takes()) await new Promise((resolve) => setTimeout(resolve, takes()));
  if (mine !== asked) return;
  if (options.replace) history.replaceState(history.state, "", url);
  else history.pushState(null, "", url);
  setUrl(url);
  for (const listener of moved) listener();
}
/** As the router's own: once the component is there, and after every move, also one to the address it is at. */
export const afterNavigate = (listener: () => void): void =>
  onMount(() => {
    moved.add(listener);
    listener();
    return () => void moved.delete(listener);
  });
export const pushState = (href: string): void => void goto(href);
export const replaceState = (href: string): void => void goto(href, { replace: true });
export const invalidateAll = async (): Promise<void> => undefined;
export const beforeNavigate = (): void => undefined;
