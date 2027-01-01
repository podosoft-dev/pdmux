import { DesktopSession, provideDesktopSession } from "../src/lib/desktop/session.svelte";

/**
 * The desktop app's connection for a component page: `?signin=in` signed in, `person` signed out by the person,
 * `ended` signed out by the server, `away` signed in with the server away, `unnamed` the same before it said who it is. The bridge only marks the page, so a spec can see the button asked for a sign-in.
 */
export function provideSignIn(): DesktopSession | null {
  const state = new URLSearchParams(location.search).get("signin");
  if (!state) return null;
  const mark = async (): Promise<void> => void (document.documentElement.dataset.signInAsked = "true");
  const signedIn = state === "in" || state === "away" || state === "unnamed";
  const user = state === "in" || state === "away" ? { id: "u1", name: "Robin Example", email: "robin@example.test" } : null;
  const status = { local: true, connected: state === "in", signedIn, signInEnded: state === "ended", user };
  return provideDesktopSession(new DesktopSession(status, {
    reload: async () => undefined,
    read: async () => Response.json(status),
    bridge: () => ({ connect: mark, disconnect: async () => undefined, authenticate: async () => undefined, workspace: async () => undefined, open: async () => undefined }),
  }));
}
