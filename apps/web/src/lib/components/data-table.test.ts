import { createRawSnippet } from "svelte";
import { render } from "svelte/server";
import { describe, expect, it } from "vitest";
import TypeIcon from "@lucide/svelte/icons/type";
import DataTable, { getDataTableRowClass, type DataTableColumn, type DataTableRowContext } from "./data-table.svelte";

type Row = { name: string };

const row = createRawSnippet<[Row, DataTableRowContext]>((item) => ({
  render: () => `<td>${item().name}</td><td></td>`,
}));

describe("DataTable", () => {
  it("hides the body cells of a hideBelow column by its position", () => {
    const columns: DataTableColumn<Row>[] = [
      { key: "name", label: "Name" },
      { key: "ip", label: "IP", hideBelow: "md" },
    ];

    const { body } = render(DataTable<Row>, { props: { columns, rows: [{ name: "Ada" }], row, perPage: 0 } });

    const bodyRow = body.match(/<tbody[\s\S]*?<tr\b[^>]*?class="([^"]*)"/)?.[1] ?? "";
    expect(bodyRow).toContain("max-md:[&amp;>td:nth-child(2)]:hidden");
    expect(bodyRow).not.toContain("nth-child(1)");
    expect(getDataTableRowClass(columns)).toBe("max-md:[&>td:nth-child(2)]:hidden");
  });

  it("draws a row's details below it across every column, on a phone only", () => {
    const columns: DataTableColumn<Row>[] = [
      { key: "name", label: "Name" },
      { key: "ip", label: "IP", hideBelow: "md" },
    ];
    const details = createRawSnippet<[Row]>((item) => ({ render: () => `<dl>${item().name} details</dl>` }));

    const { body } = render(DataTable<Row>, { props: { columns, rows: [{ name: "Ada" }], row, details, perPage: 0 } });

    const rows = body.match(/<tbody[\s\S]*<\/tbody>/)?.[0].match(/<tr\b[\s\S]*?<\/tr>/g) ?? [];
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("max-md:border-b-0");
    expect(rows[1]).toContain('data-slot="row-details-row"');
    expect(rows[1]).toContain("md:hidden");
    expect(rows[1]).toMatch(/<td\b[^>]*colspan="2"/);
    expect(rows[1]).toContain("Ada details");
  });

  it("renders a column's header snippet in place of its label and sort button", () => {
    const head = createRawSnippet(() => ({ render: () => '<input type="checkbox" aria-label="Select all rows">' }));
    const columns: DataTableColumn<Row>[] = [
      { key: "name", label: "Name", sortable: true },
      { key: "selected", label: "Selected", head, sortable: true },
    ];

    const { body } = render(DataTable<Row>, { props: { columns, rows: [{ name: "Ada" }], row, perPage: 0 } });

    const headers = body.match(/<th\b[\s\S]*?<\/th>/g) ?? [];
    expect(headers).toHaveLength(2);
    expect(headers[0]).toContain("Name");
    expect(headers[0]).toContain("<button");
    expect(headers[1]).toContain('aria-label="Select all rows"');
    expect(headers[1]).not.toContain("Selected");
    expect(headers[1]).not.toContain("<button");
  });

  it("draws a column's icon before its label, hidden from assistive technology", () => {
    const head = createRawSnippet(() => ({ render: () => '<input type="checkbox" aria-label="Select all rows">' }));
    const columns: DataTableColumn<Row>[] = [
      { key: "name", label: "Name", icon: TypeIcon, sortable: true },
      { key: "plain", label: "Plain", icon: TypeIcon },
      { key: "selected", label: "Selected", icon: TypeIcon, head },
      { key: "actions", label: "" },
    ];

    const { body } = render(DataTable<Row>, { props: { columns, rows: [{ name: "Ada" }], row, perPage: 0 } });

    const headers = body.match(/<th\b[\s\S]*?<\/th>/g) ?? [];
    expect(headers).toHaveLength(4);
    for (const [index, label] of [[0, "Name"], [1, "Plain"]] as const) {
      const header = headers[index] ?? "";
      const icon = header.match(/<svg\b[^>]*data-label-icon[^>]*>/)?.[0] ?? "";
      expect(icon).toContain('aria-hidden="true"');
      expect(icon).toContain("lucide-type");
      // the icon comes before the words, and the words are still there
      expect(header.indexOf("data-label-icon")).toBeLessThan(header.indexOf(label));
    }
    // a custom header snippet replaces the icon too; a column without one draws none
    expect(headers[2]).not.toContain("data-label-icon");
    expect(headers[3]).not.toContain("<svg");
  });
});
