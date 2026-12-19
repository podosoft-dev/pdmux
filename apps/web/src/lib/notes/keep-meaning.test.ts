import { describe, expect, it } from "vitest";
import { FLEET_FIELD_GROUPS, FLEET_NUMBER_BOUNDS, FLEET_SETTING_FALLBACK, draftFrom, parseNumberField, reviewDraft } from "#lib/dashboard/fleet-settings.js";
import { loadMessages } from "#lib/i18n/messages.js";
import { keepMeaning } from "./keep-meaning";

describe("how long notes are kept is set in days, among the other retention settings", () => {
  it("[TC-PDCOORD-135] takes 0 to 90 days and refuses the rest, 30 where the server does not say", () => {
    expect(FLEET_FIELD_GROUPS.find((group) => group.id === "history")?.keys).toContain("sessionNoteRetentionDays");
    expect(FLEET_NUMBER_BOUNDS.sessionNoteRetentionDays).toEqual({ min: 0, max: 90 });
    for (const days of ["0", "90"]) expect(parseNumberField("sessionNoteRetentionDays", days)).toEqual({ ok: true, value: Number(days) });
    for (const days of ["-1", "91"]) expect(parseNumberField("sessionNoteRetentionDays", days)).toEqual({ ok: false, reason: "range" });
    const { sessionNoteRetentionDays: _days, ...older } = FLEET_SETTING_FALLBACK;
    expect(draftFrom(older).sessionNoteRetentionDays).toBe("30");
    const saved = { ...older, sessionNoteRetentionDays: 7 };
    expect(reviewDraft(saved, { ...draftFrom(saved), sessionNoteRetentionDays: "14" }).patch).toEqual({ sessionNoteRetentionDays: 14 });
  });

  it("[TC-PDCOORD-135] says what 0 means, that fewer days delete notes, and nothing when nothing is lost", async () => {
    for (const locale of ["en", "ko"]) {
      const copy = (await loadMessages(locale)).notes;
      expect(keepMeaning(0, 30, copy)).toBe(`${copy.keepZero} ${copy.keepZeroNow}`);
      expect(keepMeaning(0, 0, copy)).toBe(copy.keepZero);
      expect(keepMeaning(7, 30, copy)).toBe(copy.keepLess.replace("{days}", "7"));
      expect(keepMeaning(1, 30, copy)).toBe(copy.keepLessOne);
      expect([keepMeaning(30, 30, copy), keepMeaning(90, 30, copy)]).toEqual(["", ""]);
    }
  });
});
