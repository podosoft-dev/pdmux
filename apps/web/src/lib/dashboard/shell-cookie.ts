/**
 * Which shell this device's media query last resolved to: `wide` (rail, toolbar, pane grid) or
 * `stacked` (the phone's bottom tabs and one pane).
 *
 * The server cannot evaluate `SHELL_STACKED_QUERY`, and its user-agent guess (`looksLikePhone`)
 * is wrong for a phone-sized user agent on a wide screen: an unfolded foldable phone (about
 * 890x626, phone user agent) got the phone's markup from the server while the stylesheet already
 * laid out the desktop shell, on every load. The client writes what it measured here, and the
 * server reads it before it falls back to the guess. A cookie and not localStorage for the same
 * reason as `activeLayoutCookie`: the server draws the first screen.
 *
 * Per device, not per user, and nothing secret: one word.
 */
export const SHELL_COOKIE = "pdmux_shell";

export type ShellKind = "wide" | "stacked";

const ONE_YEAR_SECONDS = 60 * 60 * 24 * 365;

/** Read a cookie value as a shell kind; anything else is no answer. */
export function parseShellCookie(value: string | undefined | null): ShellKind | null {
  return value === "wide" || value === "stacked" ? value : null;
}

/** Remember the shell the media query resolved to. Written only when it differs from what is stored. */
export function rememberShell(stacked: boolean): void {
  if (typeof document === "undefined") return;
  const kind: ShellKind = stacked ? "stacked" : "wide";
  const current = document.cookie.split("; ").find((entry) => entry.startsWith(`${SHELL_COOKIE}=`));
  if (current === `${SHELL_COOKIE}=${kind}`) return;
  const secure = location.protocol === "https:" ? ";secure" : "";
  document.cookie = `${SHELL_COOKIE}=${kind};path=/;max-age=${ONE_YEAR_SECONDS};samesite=lax${secure}`;
}
