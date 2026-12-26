import admin from "../../src/lib/i18n/catalogs/admin-dashboard/en.json";
import adminKorean from "../../src/lib/i18n/catalogs/admin-dashboard/ko.json";
import english from "../../src/lib/i18n/catalogs/app/en.json";
import korean from "../../src/lib/i18n/catalogs/app/ko.json";

// The language is the address's, as the server's would be the person's.
const words = (locale: "en" | "ko") => {
  const [base, app] = locale === "ko" ? [adminKorean, korean] : [admin, english];
  // The app catalog adds keys inside module namespaces, as the message loader merges them.
  return { locale, messages: { ...base, ...app, settings: { ...base.settings, ...app.settings } } };
};
const data = words(new URLSearchParams(location.search).get("lang") === "ko" ? "ko" : "en");
export const page = { url: new URL("http://127.0.0.1:5253/terminals"), params: {}, data, state: {} };
