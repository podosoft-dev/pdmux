import english from "../src/lib/i18n/catalogs/app/en.json";
import korean from "../src/lib/i18n/catalogs/app/ko.json";

/** The whole help under the "Allow bypass" switch: the short text, who may turn it on, then what is behind "Details". */
export function bypassHelp(locale: "en" | "ko"): string {
  const s = (locale === "en" ? english : korean).workflows.settings;
  return [s.allowBypassHelp, s.allowBypassAdmin, s.allowBypassAnswers, s.allowBypassWaits, s.allowBypassKeeps, s.allowBypassParent, s.allowBypassAsking].join(" ");
}
