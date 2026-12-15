/**
 * What a person typed, out of everything a terminal sent as input.
 *
 * A terminal also sends what nobody typed, in the same frames as the keys: that it has the focus, where the cursor is,
 * what it is. The focus report is the one that matters here. The first key makes a pane the owner of its session's
 * size, the host answers with a full screen that carries the session's modes, and a terminal told again that focus
 * reports are on sends one: between the first key and the second. ConPTY always turns them on, bash does not, so only
 * the Windows check saw it. The forms are those the agent takes out (`terminalReply` in
 * agent/internal/session/render.go), and the two focus reports.
 */
const REPLIES = new RegExp(
  [
    "\\x1b\\[[?>][0-9;]*c",
    "\\x1b\\[\\??[0-9]+;[0-9]+(?:;[0-9]+)?R",
    "\\x1b\\[[0-9]n",
    "\\x1b\\[\\??[0-9]+;[0-9]+\\$y",
    "\\x1b\\[\\?[0-9]+u",
    "\\x1b\\[[0-9;]*t",
    "\\x1b\\][0-9]+;[^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)",
    "\\x1bP[^\\x1b]*\\x1b\\\\",
    "\\x1b\\[[IO]",
  ].join("|"),
  "g",
);

export function typedInput(sent) {
  return sent.replace(REPLIES, "");
}

/** The command and its Enter were sent, whole and in order, and nothing was typed after them. */
export function sentCommand(sent, command) {
  return typedInput(sent).endsWith(`${command}\r`);
}
