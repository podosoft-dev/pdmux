import admin from "../../src/lib/i18n/catalogs/admin-dashboard/en.json";
import adminKorean from "../../src/lib/i18n/catalogs/admin-dashboard/ko.json";
import english from "../../src/lib/i18n/catalogs/app/en.json";
import korean from "../../src/lib/i18n/catalogs/app/ko.json";

const query = new URLSearchParams(location.search);
const locale = query.get("lang") === "ko" ? "ko" : "en";
const [base, app] = locale === "ko" ? [adminKorean, korean] : [admin, english];
const data = { locale, messages: { ...base, ...app, settings: { ...base.settings, ...app.settings } } };
// `path`: the address the screen thinks it is on.
let url = $state.raw(new URL(query.get("path") ?? "/terminals", location.origin));
export const page = {
  get url() {
    return url;
  },
  params: {},
  data,
  state: {},
};
addEventListener("go", (event) => {
  url = new URL((event as CustomEvent<string>).detail, location.origin);
});
