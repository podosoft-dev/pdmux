import app from "../../src/lib/i18n/catalogs/app/en.json";
import admin from "../../src/lib/i18n/catalogs/admin-dashboard/en.json";
import appKo from "../../src/lib/i18n/catalogs/app/ko.json";
import adminKo from "../../src/lib/i18n/catalogs/admin-dashboard/ko.json";
// `?lang=ko` draws the Korean catalogues; the app catalog adds keys inside module namespaces, as the message loader merges them.
const korean = typeof location !== "undefined" && new URLSearchParams(location.search).get("lang") === "ko";
const [a, b] = korean ? [adminKo, appKo] : [admin, app];
const settings = { ...a.settings, ...b.settings };
export const page = { data: { locale: korean ? "ko" : "en", messages: { ...a, ...b, settings } } };
