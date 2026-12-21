import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import InfoHint from "./info-hint.svelte";
import InfoHintInMenu from "./test-fixtures/info-hint-in-menu.svelte";

vi.mock("$app/state", async () => {
  const { loadMessages } = await import("#lib/i18n/messages.js");
  return { page: { url: new URL("http://localhost/"), data: { locale: "en", messages: await loadMessages("en") } } };
});

const button = (body: string): string => /<button[^>]*data-info-hint[^>]*>/.exec(body)?.[0] ?? "";
const attribute = (tag: string, name: string): string | undefined => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];

describe("InfoHint", () => {
  it("is a button of its own that names what it explains and is read with the text", () => {
    const { body } = render(InfoHint, { props: { label: "Throttle", text: "At most one." } });
    expect(attribute(button(body), "aria-label")).toBe("Help: Throttle");
    expect(attribute(button(body), "type")).toBe("button");
    const id = attribute(button(body), "aria-describedby");
    expect(body).toContain(`<span id="${id}" hidden`);
    expect(body).toMatch(/hidden[^>]*>At most one\.<\/span>/);
  });

  it("keeps the text under the id a field names, with several texts in one", () => {
    const { body } = render(InfoHint, { props: { label: "Throttle", text: ["At most one.", "Per target."], descriptionId: "throttle-help" } });
    expect(body).toMatch(/<span id="throttle-help" hidden[^>]*>At most one\. Per target\.<\/span>/);
    expect(attribute(button(body), "aria-describedby")).toBe("throttle-help");
  });
});

describe("InfoHintMenuRow", () => {
  it("is a menu item of its own beside the item it explains", () => {
    const { body } = render(InfoHintInMenu, { props: { label: "Wake", text: "Types a line." } });
    const items = body.match(/<[a-z]+[^>]*role="menuitem"[^>]*>/g) ?? [];
    expect(items).toHaveLength(2);
    expect(attribute(items[1] ?? "", "aria-label")).toBe("Help: Wake");
    const id = attribute(items[0] ?? "", "aria-describedby");
    expect(id).toBeTruthy();
    expect(body).toMatch(new RegExp(`<span id="${id}" hidden[^>]*>Types a line\\.</span>`));
  });
});
