/** Where the page asked to go, for the spec to read (`window.went`). */
export async function goto(url: string | URL): Promise<void> {
  const target = window as unknown as { went?: string[] };
  (target.went ??= []).push(String(url));
}
export const beforeNavigate = (): void => undefined;
export const afterNavigate = (): void => undefined;
export const invalidate = async (): Promise<void> => undefined;
export const invalidateAll = async (): Promise<void> => undefined;
export const replaceState = (): void => undefined;
export const pushState = (): void => undefined;
