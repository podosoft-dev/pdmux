import { onMount } from "svelte";

/** Where the page asked to go, for the spec to read (`window.went`). */
export async function goto(url: string | URL): Promise<void> {
  const target = window as unknown as { went?: string[] };
  (target.went ??= []).push(String(url));
}
export const afterNavigate = (): void => undefined;
export const invalidate = async (): Promise<void> => undefined;
export const invalidateAll = async (): Promise<void> => undefined;
export const replaceState = (): void => undefined;
export const pushState = (): void => undefined;

/**
 * As SvelteKit does it: a navigation that leaves the document asks through `beforeunload`, one inside the application
 * through the callback alone. `window.navigate()` is the second and answers whether it may go.
 */
export function beforeNavigate(callback: (navigation: { type: "leave" | "link"; cancel: () => void }) => void): void {
  onMount(() => {
    const leave = (event: Event): void => callback({ type: "leave", cancel: () => event.preventDefault() });
    window.addEventListener("beforeunload", leave);
    (window as unknown as { navigate?: () => boolean }).navigate = () => {
      let allowed = true;
      callback({ type: "link", cancel: () => (allowed = false) });
      return allowed;
    };
    return () => window.removeEventListener("beforeunload", leave);
  });
}
