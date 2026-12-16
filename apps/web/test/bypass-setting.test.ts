import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";
import BypassSetting from "../src/lib/workflows/components/bypass-setting.svelte";

const page = vi.hoisted(() => ({ data: { locale: "en", messages: {} as unknown } }));
vi.mock("$app/state", () => ({ page }));

const catalogs = { en: english, ko: korean } as const;
const sentences = (text: string): number => text.split(".").filter((part) => part.trim() !== "").length;
const DETAIL_KEYS = ["allowBypassAnswers", "allowBypassWaits", "allowBypassKeeps", "allowBypassParent", "allowBypassAsking"] as const;
// The same strings as the HTML serializer writes them.
const html = (text: string): string => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

function draw(locale: "en" | "ko", open: boolean): string {
  page.data = { locale, messages: catalogs[locale] };
  return render(BypassSetting, { props: { checked: false, disabled: false, canManage: true, onCheckedChange: () => {}, open } }).body;
}

describe("[TC-PDWEB-339] the bypass help is short, and the rest is behind a disclosure", () => {
  for (const locale of ["en", "ko"] as const) {
    const s = catalogs[locale].workflows.settings;

    it(`[TC-PDWEB-339] ${locale}: the short text is shown, a real button opens the details, and the details are hidden until then`, () => {
      const closed = draw(locale, false);
      expect(closed).toContain(html(s.allowBypassHelp));
      expect(sentences(s.allowBypassHelp)).toBeLessThanOrEqual(4);
      expect(closed).toMatch(/<button[^>]*data-testid="workflow-settings-bypass-details"[^>]*aria-expanded="false"|<button[^>]*aria-expanded="false"[^>]*data-testid="workflow-settings-bypass-details"/);
      expect(closed).toContain("pointer-coarse:h-11");
      expect(closed).toContain(html(s.allowBypassDetails));
      // Closed, the details carry `hidden`: out of the accessibility tree until the trigger is pressed.
      expect(closed).toMatch(/<div[^>]*data-testid="workflow-settings-bypass-details-body"[^>]*hidden=""/);
    });

    it(`[TC-PDWEB-339] ${locale}: opened, every sentence of the old paragraph is there`, () => {
      const open = draw(locale, true);
      expect(open).toContain(html(s.allowBypassHelp));
      expect(open).not.toMatch(/<div[^>]*data-testid="workflow-settings-bypass-details-body"[^>]*hidden=""/);
      expect(open).toContain('aria-expanded="true"');
      for (const key of DETAIL_KEYS) expect(open).toContain(html(s[key]));
    });
  }

  it("[TC-PDWEB-339] both languages keep the same number of sentences, short and in the details", () => {
    const count = (locale: "en" | "ko", keys: readonly string[]): number => {
      const s = catalogs[locale].workflows.settings as Record<string, string>;
      return keys.reduce((n, key) => n + sentences(s[key] ?? ""), 0);
    };
    expect(count("ko", ["allowBypassHelp"])).toBe(count("en", ["allowBypassHelp"]));
    expect(count("ko", DETAIL_KEYS)).toBe(count("en", DETAIL_KEYS));
  });
});
