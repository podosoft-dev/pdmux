import admin from "../../src/lib/i18n/catalogs/admin-dashboard/en.json";
import adminKorean from "../../src/lib/i18n/catalogs/admin-dashboard/ko.json";
import english from "../../src/lib/i18n/catalogs/app/en.json";
import korean from "../../src/lib/i18n/catalogs/app/ko.json";

// The language is the address's, as the server's would be the person's.
const ko = new URLSearchParams(location.search).get("lang") === "ko";
const [base, app] = ko ? [adminKorean, korean] : [admin, english];
// The app catalog adds keys inside module namespaces, as the message loader merges them.
export const page = { url: new URL(location.href), params: {}, state: {}, data: { locale: ko ? "ko" : "en", messages: { ...base, ...app, settings: { ...base.settings, ...app.settings } } } };
export { updated } from "./upgrade.svelte";
