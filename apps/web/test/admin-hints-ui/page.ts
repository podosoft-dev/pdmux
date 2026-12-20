import admin from "../../src/lib/i18n/catalogs/admin-dashboard/en.json";
import adminKorean from "../../src/lib/i18n/catalogs/admin-dashboard/ko.json";
import english from "../../src/lib/i18n/catalogs/app/en.json";
import korean from "../../src/lib/i18n/catalogs/app/ko.json";

// The language is the address's, as the server's would be the person's.
const ko = new URLSearchParams(location.search).get("lang") === "ko";
const [base, app] = ko ? [adminKorean, korean] : [admin, english];
type Words = { [key: string]: Words | string };
/** The app's catalogue over the managed one, as the message loader merges them. */
const merge = (one: Words, two: Words): Words => {
  const out = { ...one };
  for (const [key, value] of Object.entries(two)) {
    const before = out[key];
    out[key] = typeof value === "object" && typeof before === "object" ? merge(before, value) : value;
  }
  return out;
};
export const page = { url: new URL(location.href), params: {}, state: {}, data: { locale: ko ? "ko" : "en", messages: merge(base as Words, app as Words) } };
