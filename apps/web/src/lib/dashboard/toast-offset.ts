import type { ToasterProps } from "svelte-sonner";

type Offset = ToasterProps["offset"];

/**
 * The settings dialog's height, as `settings-dialog.svelte` draws it (`h-[min(40rem,…)]`); a spec
 * reads the component to keep the two equal. ⚠ IT WAS 52rem HERE AFTER THE DIALOG BECAME 40rem
 * (2026-12 redesign), and a failed save's toast sat on Save and Cancel at 1440×900.
 */
export const SETTINGS_DIALOG_HEIGHT = "40rem";

/** The settings dialog's footer buttons, which a toast must not cover while it is open. */
const SETTINGS_OFFSET: Offset = { bottom: `calc(max(1rem, (100dvh - ${SETTINGS_DIALOG_HEIGHT}) / 2) + 5rem)` };
const SETTINGS_MOBILE_OFFSET: Offset = { bottom: "6rem" };
/** The edit panel's footer, at the screen's bottom edge on the right (a bottom sheet on a phone). */
const PANEL_OFFSET: Offset = { bottom: "5rem" };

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
 * `keyRow` is the drawn height of the terminal's key row, 0 while there is none. The row lies
 * directly on the tab bar, or on the screen's edge where there is no bar (a touch tablet), so
 * the two heights add up: before, a toast covered every key of a phone's row (#92).
 *
 * Zero for both means neither is there: sonner's defaults, so desktop placement does not move.
 * An open settings dialog or edit panel lifts the toasts above its footer instead: Save, Cancel
 * and Close stay clickable while a toast is up.
 */
export function toastOffsets(settingsOpen: boolean, tabBar: number, panelOpen = false, keyRow = 0): { offset: Offset; mobileOffset: Offset } {
  if (settingsOpen) return { offset: SETTINGS_OFFSET, mobileOffset: SETTINGS_MOBILE_OFFSET };
  if (panelOpen) return { offset: PANEL_OFFSET, mobileOffset: SETTINGS_MOBILE_OFFSET };
  const taken = tabBar + keyRow;
  if (taken <= 0) return { offset: undefined, mobileOffset: undefined };
  return { offset: { bottom: `calc(${taken}px + 1.5rem)` }, mobileOffset: { bottom: `calc(${taken}px + 1rem)` } };
}
