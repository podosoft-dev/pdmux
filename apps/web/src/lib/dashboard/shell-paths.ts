/**
 * Where the shell's two home screens live (2026-12-10).
 *
 * `/` was the terminal grid until it became the overview dashboard; the grid moved to
 * `/terminals` unchanged. Everything that means "the terminals" — opening a pane, a phone's
 * region tabs, the desktop window's first screen — names this constant, so the next move is
 * one line and a grep for `"/"` no longer has to guess which of the two a link meant.
 */
export const DASHBOARD_PATH = "/";
export const TERMINALS_PATH = "/terminals";
/**
 * Every exchange of notes between sessions (`docs/SESSION-NOTES.md` §2). A page of the terminals: its
 * entries are in their toolbar and under their session list. The list and the Terminals place stay as they are on it.
 */
export const CONVERSATIONS_PATH = "/terminals/conversations";
export const NOTES_PATH = "/terminals/notes";

/**
 * Queries the grid reads. A bookmark or a link written while the grid was at `/` still carries
 * them there, so `/` forwards a URL holding any of them to the grid instead of dropping it on
 * the dashboard. Settings queries (`preferences`, `host`, `scope`, `tab`) are not here: the
 * shell layout answers those on every route.
 */
export const GRID_QUERY_KEYS: readonly string[] = ["gesture"];

/** The grid URL for a `/` request that carries a grid query, or null when it carries none. */
export function gridForward(url: URL): string | null {
  if (!GRID_QUERY_KEYS.some((key) => url.searchParams.has(key))) return null;
  return `${TERMINALS_PATH}${url.search}${url.hash}`;
}
