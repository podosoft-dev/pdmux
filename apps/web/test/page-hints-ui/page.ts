import appEn from "../../src/lib/i18n/catalogs/app/en.json";
import appKo from "../../src/lib/i18n/catalogs/app/ko.json";
import adminEn from "../../src/lib/i18n/catalogs/admin-dashboard/en.json";
import adminKo from "../../src/lib/i18n/catalogs/admin-dashboard/ko.json";
const korean = new URLSearchParams(location.search).get("lang") === "ko";
const app = korean ? appKo : appEn;
const admin = korean ? adminKo : adminEn;
// The app catalog adds keys inside module namespaces, as the message loader merges them.
const settings = { ...admin.settings, ...app.settings };
const apiKeys = { ...admin.apiKeys, ...app.apiKeys };
export const page = { url: new URL(location.href), state: {}, params: {}, data: { locale: korean ? "ko" : "en", messages: { ...admin, ...app, settings, apiKeys } } };
