import admin from "../../src/lib/i18n/catalogs/admin-dashboard/en.json";
import adminKorean from "../../src/lib/i18n/catalogs/admin-dashboard/ko.json";
import english from "../../src/lib/i18n/catalogs/app/en.json";
import korean from "../../src/lib/i18n/catalogs/app/ko.json";

const query = new URLSearchParams(location.search);
const locale = query.get("lang") === "ko" ? "ko" : "en";
const [base, app] = locale === "ko" ? [adminKorean, korean] : [admin, english];
/** What the root layout loads. The app catalog adds keys inside module namespaces, as the message loader merges them. */
const data = { user: { id: "u1", name: "Haneul" }, locale, shellHint: false, messages: { ...base, ...app, settings: { ...base.settings, ...app.settings } } };

let url = $state.raw(new URL(location.href));
export const page = {
  get url() {
    return url;
  },
  params: {},
  state: {},
  data,
};
export const setUrl = (next: URL): void => {
  url = next;
};
addEventListener("popstate", () => setUrl(new URL(location.href)));
