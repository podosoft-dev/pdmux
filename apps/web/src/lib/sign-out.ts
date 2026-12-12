import { goto } from "$app/navigation";
import { api } from "#lib/api.js";

/**
 * Signing out of the web app, in one place. The rail's account menu, the phone's account row and
 * the two-factor setup page each had their own copy, and they disagreed about where to land (`/`
 * or `/login`). `/login` is where the shell's guard sends a signed-out visitor anyway, so going
 * there directly skips a redirect.
 *
 * The desktop app signs out of its SERVER through its bridge (`lib/desktop/user-menu.svelte`):
 * a different act with a different call, which is why it does not use this.
 * PodoKit's managed admin console menus (`account-menu.svelte`) keep their own (managed files).
 */
export async function signOut(): Promise<void> {
  await api.auth.signOut();
  await goto("/login", { invalidateAll: true });
}
