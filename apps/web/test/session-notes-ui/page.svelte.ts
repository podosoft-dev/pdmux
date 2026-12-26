import admin from "../../src/lib/i18n/catalogs/admin-dashboard/en.json";
import adminKorean from "../../src/lib/i18n/catalogs/admin-dashboard/ko.json";
import english from "../../src/lib/i18n/catalogs/app/en.json";
import korean from "../../src/lib/i18n/catalogs/app/ko.json";

// The language is the address's, as the server's would be the person's.
const words = (locale: "en" | "ko") => {
  const [base, app] = locale === "ko" ? [adminKorean, korean] : [admin, english];
  // The app catalog adds keys inside module namespaces, as the message loader merges them.
  return { user: { id: "u1", name: "Haneul" }, locale, messages: { ...base, ...app, settings: { ...base.settings, ...app.settings } } };
};
let data = $state.raw(words(new URLSearchParams(location.search).get("lang") === "ko" ? "ko" : "en"));
let state = $state.raw<Record<string, unknown>>({});
export const page = {
  url: new URL(location.href),
  params: {},
  get data() {
    return data;
  },
  /** Shallow history state, as SvelteKit keeps it: set by `pushState`, given back by Back. */
  get state() {
    return state;
  },
};
export function setState(next: Record<string, unknown>): void {
  state = next;
}
/** Choosing a language loads no page again: the new words come as new page data (`shell-language-switch.svelte`). */
addEventListener("choose-language", (event) => {
  data = words((event as CustomEvent<"en" | "ko">).detail);
});
addEventListener("popstate", (event) => setState((event.state as Record<string, unknown> | null) ?? {}));
