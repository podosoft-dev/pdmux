/**
 * How a request log writes an address. Some addresses are themselves the secret: who has one can use it, so its
 * secret part is replaced and the rest stays. Add a route or a query name here when an address carries a token.
 */

/**
 * A path, an address or a whole log line with the secret parts replaced.
 *
 * In turn: the segment after a route whose next segment is the secret; a secret query value; the same inside the
 * query of another address. The sign-in page carries the address it came from that way, so a slash is also `%2F`.
 * `\u001b`: the dev server colours its line, and a colour code ends the value.
 */
export function pathForLog(text: string): string {
  return text
    .replace(
      /((?:\/|%2F)(?:workflows(?:\/|%2F)hooks|notify(?:\/|%2F)actions|notify(?:\/|%2F)a|auth(?:\/|%2F)reset-password|accept-invitation)(?:\/|%2F))(?:(?!%2F|%3F|%26|%23)[^/?#&\s\u001b])+/gi,
      "$1[hidden]",
    )
    .replace(/([?&](?:token|code|state|code_challenge|signature|secret|key|ticket|otp|invitationId)=)[^&#\s\u001b]+/gi, "$1[hidden]")
    .replace(/((?:%3F|%26)(?:token|code|state|code_challenge|signature|secret|key|ticket|otp|invitationId)%3D)(?:(?!%26|%23)[^&#\s\u001b])+/gi, "$1[hidden]");
}
