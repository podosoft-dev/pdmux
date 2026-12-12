import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import { loadMessages, type Messages } from "#lib/i18n/messages.js";
import TablePagination from "./table-pagination.svelte";

const page = vi.hoisted(() => ({ data: {} as { locale?: string; messages?: Messages } }));
vi.mock("$app/state", () => ({ page }));

async function renderIn(locale: string): Promise<string> {
  page.data = { locale, messages: await loadMessages(locale) };
  return render(TablePagination, { props: { count: 40, perPage: 15, label: "40 rows" } }).body;
}

describe("TablePagination", () => {
  it("labels the pager in the active locale instead of the primitives' English fallback", async () => {
    const body = await renderIn("ko");

    expect(body).toContain('aria-label="페이지 이동"');
    expect(body).toContain('aria-label="이전 페이지로 이동"');
    expect(body).toContain('aria-label="다음 페이지로 이동"');
    expect(body).toContain('<span class="max-sm:hidden">이전</span>');
    expect(body).toContain('<span class="max-sm:hidden">다음</span>');
    expect(body).not.toMatch(/Previous|Next|Go to (previous|next) page|aria-label="pagination"/);
    // The wrapper replaces the fallback content, so it must keep the chevrons.
    expect(body).toContain("lucide-chevron-left");
    expect(body).toContain("lucide-chevron-right");
  });

  it("keeps the English labels in English", async () => {
    const body = await renderIn("en");

    expect(body).toContain('aria-label="Go to previous page"');
    expect(body).toContain('aria-label="Go to next page"');
    expect(body).toContain('<span class="max-sm:hidden">Previous</span>');
    expect(body).toContain('<span class="max-sm:hidden">Next</span>');
  });
});
