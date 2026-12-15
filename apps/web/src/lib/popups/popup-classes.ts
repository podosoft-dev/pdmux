/**
 * The four popups (design contract §6 rule 4): a menu, a confirm, an edit panel and the settings
 * window — and a fifth kind beside them, the file viewer a terminal link opens (`VIEWER_CONTENT`). The menu is shadcn's `DropdownMenu` as it is; the other three are framed here, so their
 * sizes, their scrim and their phone shape are written once.
 *
 * ⚠ THE SCRIM DARKENS AND NEVER BLURS. shadcn's overlay blurs (`backdrop-blur-xs`); a blurred
 * dashboard reads as "something is loading behind this", and the terminals behind a confirm are
 * exactly what the person is deciding about. Each frame passes its own overlay class instead of
 * editing `ui/**`.
 *
 * ⚠ ONE PHONE BREAKPOINT. Below 900px (the shell's stack breakpoint, `SHELL_STACK_MAX_WIDTH`) a
 * confirm and an edit panel rise from the bottom and the settings window fills the screen. The
 * classes use `max-[899px]:` rather than Tailwind's `md`, so the popups change shape at the same
 * width the shell does.
 */

/** A darkening scrim with no blur. */
export const SCRIM = "bg-scrim supports-backdrop-filter:backdrop-blur-none backdrop-blur-none";

/**
 * The edit panel's scrim: from 1200px the panel sits over an area the shell already gives to side
 * panels (the dock's place), so nothing behind it is dimmed; below that it covers content, and the
 * scrim says so. The 1200px rule is in `app.extensions.css`: PodoKit's managed overlay rule is
 * outside any layer, so a utility here cannot undo it.
 */
export const PANEL_SCRIM = SCRIM;

/** The confirm: 400px, centred; a bottom sheet on a phone. */
export const CONFIRM_CONTENT = [
  "bg-popover text-popover-foreground ring-foreground/10 fixed z-50 flex flex-col gap-4 p-5 text-sm shadow-lg ring-1 outline-none",
  "data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0 duration-100",
  "top-1/2 left-1/2 w-[calc(100%-2rem)] max-w-[400px] -translate-x-1/2 -translate-y-1/2 rounded-xl",
  "max-[899px]:top-auto max-[899px]:bottom-0 max-[899px]:left-0 max-[899px]:w-full max-[899px]:max-w-none",
  "max-[899px]:translate-x-0 max-[899px]:translate-y-0 max-[899px]:rounded-b-none",
  "max-[899px]:pb-[calc(1.25rem+env(safe-area-inset-bottom))]",
].join(" ");

/** The edit panel: 480px on the right, full height; a bottom sheet on a phone. */
export const PANEL_CONTENT = [
  "bg-background text-foreground border-line-soft fixed z-50 flex flex-col text-ui shadow-lg outline-none",
  "data-open:animate-in data-closed:animate-out data-open:fade-in-0 data-closed:fade-out-0 duration-150",
  "inset-y-0 right-0 h-dvh w-[480px] max-w-full border-s",
  "max-[899px]:inset-x-0 max-[899px]:top-auto max-[899px]:h-[88dvh] max-[899px]:w-full",
  "max-[899px]:rounded-t-xl max-[899px]:border-s-0 max-[899px]:border-t",
].join(" ");

/**
 * Footer buttons: 32px at desktop widths, 44px and sharing the row on a phone. A finger gets 44px at
 * any width (`tap-target`, `app.extensions.css`): a tablet's landscape window is a desktop width.
 */
export const FOOTER_BUTTON = "max-[899px]:h-11 max-[899px]:flex-1 tap-target";

/**
 * The file viewer: one file, read-only, opened from a terminal link. Centred, at most 960px wide
 * (48px clear of the window's edges) and `min(80vh, 900px)` high; the whole screen on a phone.
 *
 * ⚠ IT HOLDS NO LIST AND OPENS NOTHING ON TOP OF ITSELF. Another link replaces what it shows, and
 * "Open in Files" closes it before the explorer takes over: a viewer is a look, not a place.
 */
export const VIEWER_CONTENT = [
  "bg-popover text-popover-foreground ring-foreground/10 fixed z-50 flex flex-col overflow-hidden text-ui shadow-lg ring-1 outline-none",
  "data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0 duration-100",
  "top-1/2 left-1/2 w-[min(960px,calc(100vw-48px))] h-[min(80vh,900px)] -translate-x-1/2 -translate-y-1/2 rounded-xl",
  "max-[899px]:inset-0 max-[899px]:h-dvh max-[899px]:w-full max-[899px]:translate-x-0 max-[899px]:translate-y-0",
  "max-[899px]:rounded-none max-[899px]:ring-0 max-[899px]:pb-[env(safe-area-inset-bottom)]",
].join(" ");

/**
 * A window drawn with shadcn's `Dialog.Content` (the new-workflow gallery), as the settings window is on
 * a phone: the whole screen. Its place is the part of the window a person sees, `--pdmux-visible-top`
 * and `--pdmux-visible-height` (the on-screen keyboard takes the rest), and the whole screen without them.
 * ⚠ `max-w-none!`: shadcn's `sm:max-w-*` would otherwise win from 640px to 899px.
 */
export const WINDOW_PHONE = [
  "max-[899px]:top-[var(--pdmux-visible-top,0px)] max-[899px]:left-0 max-[899px]:h-[var(--pdmux-visible-height,100dvh)] max-[899px]:max-h-none",
  "max-[899px]:w-full max-[899px]:max-w-none! max-[899px]:translate-x-0 max-[899px]:translate-y-0 max-[899px]:rounded-none max-[899px]:ring-0",
  "max-[899px]:pb-[calc(1rem+env(safe-area-inset-bottom))]",
].join(" ");
