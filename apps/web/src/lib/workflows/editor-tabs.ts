/**
 * The views of a workflow's page and their addresses: `/workflows/:id` is the editor, `?tab=` names another, and
 * `?tab=issues&issue=<key>` one issue of the issues view.
 */
export const EDITOR_TABS = ["editor", "runs", "issues", "settings"] as const;
export type EditorTab = (typeof EDITOR_TABS)[number];

/** What is read of an address: the page's own is a read-only `URL`. */
interface Address { readonly href: string; readonly searchParams: { get(name: string): string | null } }

/** The view an address asks for; the editor for none and for one this page does not know. */
export function editorTab(url: Address): EditorTab {
  const asked = url.searchParams.get("tab");
  return EDITOR_TABS.find((tab) => tab === asked) ?? "editor";
}

/** The issue an address opens, only in the issues view. */
export function issueAt(url: Address): string | null {
  return editorTab(url) === "issues" ? url.searchParams.get("issue") || null : null;
}

/** The same page's address with another view; what else the address says stays. */
export function tabAddress(url: Address, tab: EditorTab, issue: string | null = null): URL {
  const next = new URL(url.href);
  if (tab === "editor") next.searchParams.delete("tab");
  else next.searchParams.set("tab", tab);
  if (tab === "issues" && issue !== null) next.searchParams.set("issue", issue);
  else next.searchParams.delete("issue");
  return next;
}
