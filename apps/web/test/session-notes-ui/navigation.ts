import { setState } from "./page.svelte.ts";
export function pushState(_url: string | URL, state: Record<string, unknown>): void {
  history.pushState(state, "");
  setState(state);
}
export function replaceState(_url: string | URL, state: Record<string, unknown>): void {
  history.replaceState(state, "");
  setState(state);
}
export const goto = async (): Promise<void> => undefined;
export const beforeNavigate = (): void => undefined;
export const afterNavigate = (): void => undefined;
export const invalidate = async (): Promise<void> => undefined;
export const invalidateAll = async (): Promise<void> => undefined;
