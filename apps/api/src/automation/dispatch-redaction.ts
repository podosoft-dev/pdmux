import type { DispatchView } from "./session-dispatch.service";

/**
 * A dispatch as a read-tier key sees it: its state, its result code and its times. A screen
 * read's rows are the session's screen text, the host's sentence and the activity come from
 * the program in the session, so none of them is given.
 */
export function dispatchForReadKey(view: DispatchView): DispatchView {
  return { ...view, lines: [], message: null, activity: null };
}
