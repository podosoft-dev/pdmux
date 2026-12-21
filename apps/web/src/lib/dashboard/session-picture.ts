/**
 * The app's half of a picture put into a terminal (`@pdmux/ui`, `TerminalPicture`): prepare it, send it to the
 * session's host and answer its path there, or say in a person's words why it is not there.
 *
 * ⚠ NOTHING OF THE PICTURE LEAVES HERE BUT ITS BYTES. Its name is not sent, and no error or log holds either.
 */
import type { TerminalSlot } from "@pdmux/core";
import type { PictureAnswer, PictureSending } from "@pdmux/ui";
import type { Messages } from "#lib/i18n/messages.js";
import { preparePicture } from "./picture-prepare";

/** `terminalApi.picture`. It rejects with the server's code as `code`, or with none when no answer came. */
export type PostPicture = (slot: TerminalSlot, body: Blob, sending: PictureSending) => Promise<{ path: string }>;

/** The same picture meets the same refusal each time: no "Try again" for these. */
const FINAL: readonly string[] = ["PICTURE_TYPE_UNSUPPORTED", "PICTURE_TOO_LARGE", "PAYLOAD_TOO_LARGE", "PICTURE_TOO_MANY_PIXELS"];

/** `TerminalGrid`'s `onPicture`. `words` is read per picture, so a locale switch reaches the next one. */
export function pictureSender(
  post: PostPicture,
  words: () => Messages["dash"]["terminal"]["picture"],
): (slot: TerminalSlot, picture: Blob, sending: PictureSending) => Promise<PictureAnswer> {
  const refusal = (code: string | undefined): PictureAnswer => {
    const { problems, unreadable, unsent } = words();
    if (code === "UNREADABLE") return { problem: unreadable, again: false };
    if (code === undefined) return { problem: unsent, again: true };
    const said = Object.hasOwn(problems, code) ? problems[code as keyof typeof problems] : problems.FAILED;
    return { problem: said, again: !FINAL.includes(code) };
  };
  return async (slot, picture, sending) => {
    const prepared = await preparePicture(picture);
    if ("refused" in prepared) return refusal(prepared.refused);
    // Cancelled while it was being drawn. Nobody reads the answer.
    if (sending.signal.aborted) return refusal(undefined);
    try {
      return { path: (await post(slot, prepared.body, sending)).path };
    } catch (cause) {
      const code = (cause as { code?: unknown } | null)?.code;
      return refusal(typeof code === "string" ? code : undefined);
    }
  };
}
