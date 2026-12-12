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
});
