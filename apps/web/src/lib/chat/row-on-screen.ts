/**
 * Whether the list of chats shows this session's row right now: drawn, not scrolled out of sight, and with nothing over
 * it. ⚠ THE LIST BEING THERE IS NOT ENOUGH: its column can be put away, a filter can leave the row out, and a phone's
 * list lies behind what is open.
 */
export function rowOnScreen(key: string): boolean {
  const row = document.querySelector(`[data-testid="chat-row"][data-chat-key="${CSS.escape(key)}"]`);
  if (!row) return false;
  const { x, y, width, height } = row.getBoundingClientRect();
  return width > 0 && row.contains(document.elementFromPoint(x + width / 2, y + height / 2));
}
