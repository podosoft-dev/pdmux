import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { SETTINGS_DIALOG_HEIGHT, toastOffsets } from "../src/lib/dashboard/toast-offset";

/**
 * Where the shell's toasts sit. The phone geometry — a toast clear of the four tabs — is
 * measured in `tests/ui/pdmux-workflow-run.mobile.spec.ts`; this pins the two cases a
 * phone run cannot see: no bar leaves sonner's own placement alone, and the settings
 * dialog keeps its footer clear whatever the bar measures.
 */
describe("toastOffsets", () => {
  it("leaves sonner's placement alone when there is no tab bar", () => {
    expect(toastOffsets(false, 0)).toEqual({ offset: undefined, mobileOffset: undefined });
  });

  it("lifts both offsets by the bar's measured height", () => {
    expect(toastOffsets(false, 49)).toEqual({ offset: { bottom: "calc(49px + 1.5rem)" }, mobileOffset: { bottom: "calc(49px + 1rem)" } });
    expect(toastOffsets(false, 40.5).mobileOffset).toEqual({ bottom: "calc(40.5px + 1rem)" });
  });

  it("keeps the settings dialog's footer clear while it is open", () => {
    expect(toastOffsets(true, 49)).toEqual(toastOffsets(true, 0));
    expect(toastOffsets(true, 0).mobileOffset).toEqual({ bottom: "6rem" });
  });

  it("[TC-PDWEB-094] lifts the toasts by the dialog's real height, and above an open edit panel", () => {
    const dialog = readFileSync(new URL("../src/lib/settings/settings-dialog.svelte", import.meta.url), "utf8");
    expect(dialog).toContain(`h-[min(${SETTINGS_DIALOG_HEIGHT},`);
    expect(toastOffsets(false, 0, true).offset).toEqual({ bottom: "5rem" });
    expect(toastOffsets(false, 49, true).mobileOffset).toEqual({ bottom: "6rem" });
  });

  it("[TC-PDWEB-492] lifts the toasts by the tab bar and the terminal's key row together", () => {
    const above = (px: string) => ({ offset: { bottom: `calc(${px} + 1.5rem)` }, mobileOffset: { bottom: `calc(${px} + 1rem)` } });
    expect(toastOffsets(false, 53, false, 53)).toEqual(above("106px"));
    expect(toastOffsets(false, 53, false, 0), "no key row: the bar alone, as before").toEqual(above("53px"));
    expect(toastOffsets(false, 0, false, 53), "no bar: a touch tablet, or a phone's keyboard is up").toEqual(above("53px"));
    expect(toastOffsets(false, 0, false, 0), "neither: sonner's own place").toEqual({ offset: undefined, mobileOffset: undefined });
  });

  it("[TC-PDWEB-493] leaves the settings dialog's and the edit panel's offsets alone under a key row", () => {
    for (const tabBar of [0, 53]) {
      expect(toastOffsets(true, tabBar, false, 53), `settings, bar ${tabBar}`).toEqual(toastOffsets(true, tabBar));
      expect(toastOffsets(false, tabBar, true, 53), `edit panel, bar ${tabBar}`).toEqual(toastOffsets(false, tabBar, true));
    }
  });

  it("[TC-PDWEB-497] keeps the toasts above an open software keyboard, and lower things as they were without one", () => {
    const above = (px: string) => ({ offset: { bottom: `calc(${px} + 1.5rem)` }, mobileOffset: { bottom: `calc(${px} + 1rem)` } });
    expect(toastOffsets(false, 0, false, 53, 336), "the key row lies on the keyboard").toEqual(above("389px"));
    expect(toastOffsets(false, 0, false, 0, 336), "a page without a key row").toEqual(above("336px"));
    // The dialog and the panel stay as tall as the screen: whichever is higher, never the sum.
    expect(toastOffsets(true, 0, false, 53, 336).mobileOffset).toEqual({ bottom: "max(6rem, 336px + 1rem)" });
    expect(toastOffsets(false, 0, true, 53, 336)).toEqual({ offset: { bottom: "max(5rem, 336px + 1.5rem)" }, mobileOffset: { bottom: "max(6rem, 336px + 1rem)" } });
    expect(String((toastOffsets(true, 0, false, 0, 336).offset as { bottom: string }).bottom)).toMatch(/^max\(calc\(.+\), 336px \+ 1\.5rem\)$/);
    for (const [settings, panel] of [[false, false], [true, false], [false, true]] as const) {
      expect(toastOffsets(settings, 49, panel, 53, 0)).toEqual(toastOffsets(settings, 49, panel, 53));
    }
  });
});
