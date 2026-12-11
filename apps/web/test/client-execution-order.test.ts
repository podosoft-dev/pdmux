import { describe, expect, it } from "vitest";
import { appViteConfig } from "../vite.extensions";

/**
 * The client build runs every module in source order, whichever chunk it lands in.
 *
 * Rolldown merges modules into shared chunks, and the merge can tie chunks into an import
 * cycle the source does not have. SvelteKit starts the app with concurrent dynamic
 * imports, so which chunk of the cycle runs first depends on which file arrives first.
 * Reported 2026-12-11 from a phone: every page of a review build showed error 500 in
 * WebKit (iPhone), with `undefined is not an object (evaluating 'M[e.id]')`. The AI program
 * list in `lib/workflows/programs.ts` mapped over core's `BUILTIN_PROGRAM_HINTS` at module
 * load, before core's chunk had run. Chromium loaded the same files in the other order and
 * drew the page. The released build had the same kind of cycle, but there the hints sat in
 * the list's own chunk, so it worked by placement alone.
 *
 * ⚠ WHY THE CONFIG AND NOT THE PAGE. The failure needs WebKit, a signed-in dashboard and an
 * unlucky chunk layout, and the layout moves whenever unrelated code does: a page test
 * would pass on most builds with the option off. The option is what makes the order a
 * property of the source instead of the chunk layout, so the test holds the option.
 */
describe("[TC-PDWEB-072] the client build keeps source execution order", () => {
  it("turns on Rolldown's strictExecutionOrder for the client environment", () => {
    const environments = (appViteConfig as { environments?: Record<string, { build?: { rolldownOptions?: { output?: unknown } } }> })
      .environments;
    const output = environments?.client?.build?.rolldownOptions?.output;
    const single = Array.isArray(output) ? undefined : (output as { strictExecutionOrder?: boolean } | undefined);
    expect(single?.strictExecutionOrder, "the client build no longer keeps modules in source order").toBe(true);
  });
});
