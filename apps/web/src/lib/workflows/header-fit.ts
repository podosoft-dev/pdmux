/** What the editor's header gives up, in order, once its name is down to its floor. */
export const HEADER_FOLD = { unsaved: 1, counts: 2, reader: 3, actions: 4 } as const;
export const HEADER_NAME_MIN = 96;
type Widths = { scrollWidth: number; clientWidth: number };

/** Whether the row runs over, or its name is cut below the floor. A shorter name needs only itself. */
export function headerTight(row: Widths, name: Widths): boolean {
  return row.scrollWidth > row.clientWidth || name.clientWidth < Math.min(name.scrollWidth, HEADER_NAME_MIN);
}
