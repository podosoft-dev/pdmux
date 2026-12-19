import { render } from "svelte/server";
import { describe, expect, it } from "vitest";
import TableToolbar from "./table-toolbar.svelte";

const onSearch = (): void => {};

describe("TableToolbar", () => {
  it("takes no space without filters or search fields", () => {
    const { body } = render(TableToolbar, { props: { onSearch } });
    expect(body).not.toContain("<div");
  });

  it("puts the search group before the filters, with no row headings", () => {
    const { body } = render(TableToolbar, {
      props: {
        onSearch,
        searchFields: [{ value: "email", label: "Email" }, { value: "name", label: "Name" }],
        filters: [{ key: "role", label: "Role", options: [{ value: "", label: "All" }] }],
        filterHeading: "Filter",
        searchHeading: "Search",
      },
    });
    expect(body).toContain('data-slot="table-toolbar"');
    expect(body.indexOf('role="search"')).toBeLessThan(body.indexOf('role="group"'));
    expect(body).toContain('aria-label="Filter"');
    // The filter's name is inside its control; no separate heading text.
    expect(body).not.toMatch(/>Filter</);
    expect(body).toMatch(/>Role</);
  });

  it("keeps a long filter value inside its control and names it in full", () => {
    const value = "a-long-value-that-somebody-typed-without-any-spaces-0123456789";
    const { body } = render(TableToolbar, {
      props: { onSearch, filters: [{ key: "owner", label: "Owner", options: [{ value: "", label: value }] }] },
    });
    // The value shrinks and ends in an ellipsis; the trigger's title has all of it.
    expect(body).toMatch(new RegExp(`<span class="[^"]*\\btruncate\\b[^"]*\\btext-foreground\\b[^"]*" data-select-name="trigger">${value}</span>`));
    expect(body).toContain(`title="Owner ${value}"`);
  });
});
