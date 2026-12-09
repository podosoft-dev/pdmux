import type { ToasterProps } from "svelte-sonner";

type Offset = ToasterProps["offset"];

/** The settings dialog's footer buttons, which a toast must not cover while it is open. */
const SETTINGS_OFFSET: Offset = { bottom: "calc(max(1rem, (100dvh - 52rem) / 2) + 5rem)" };
const SETTINGS_MOBILE_OFFSET: Offset = { bottom: "6rem" };

/**
 * Where the shell's toasts sit, as the two offsets sonner takes.
 *
 * A toast is a fixed overlay, and sonner measures its bottom offset from the screen edge
 * (16px below 600px, 24px above). On a phone that edge is the shell's tab bar, so a toast
 * sat over the four tabs and none of them could be tapped while it was up. `tabBar` is
 * the bar's measured height — not a constant: rows, border and home-bar inset, a shorter
 * row in landscape, and 0 at desktop widths or while the keyboard hides it. Sonner's own
 * gap is kept above the bar, and both offsets carry it because the bar is still shown
 * between sonner's 600px and the shell's stacking breakpoint.
 *
 * Zero means no bar: sonner's defaults, so desktop placement does not move.
 */
export function toastOffsets(settingsOpen: boolean, tabBar: number): { offset: Offset; mobileOffset: Offset } {
  if (settingsOpen) return { offset: SETTINGS_OFFSET, mobileOffset: SETTINGS_MOBILE_OFFSET };
  if (tabBar <= 0) return { offset: undefined, mobileOffset: undefined };
  return { offset: { bottom: `calc(${tabBar}px + 1.5rem)` }, mobileOffset: { bottom: `calc(${tabBar}px + 1rem)` } };
}
