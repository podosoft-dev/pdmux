import { assertStorable } from "./text-cut";

/**
 * A `onBeforeHandle` hook for app routes: a NUL or a lone surrogate in a filter or a path parameter is a typed 400
 * (`TEXT_NOT_STORABLE`) before any query runs, not a 500 from the database. Bodies are checked by the services that
 * store them, each with its own bound. `refuse-unstorable-input.spec.ts` lists the plugins that must carry it.
 */
export function refuseUnstorableInput({ query, params }: { query?: unknown; params?: unknown }): void {
  assertStorable({ query: query ?? null, params: params ?? null });
}
