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
});
