import type { ResolvedConnection } from "./http-connections.service";
import { EgressError, type EgressRequest, type EgressResponse, type EgressSender } from "./http-egress";
import { hiderOf, type Hider } from "./hidden-values";

type Stored = Pick<ResolvedConnection, "headers" | "enteredBy">;

/** Of a connection as it was read once: a tracker's step sends many requests over it. */
const hiders = new WeakMap<Stored["headers"], { enteredBy: Stored["enteredBy"]; hider: Hider }>();

function hiderFor({ headers, enteredBy }: Stored): Hider {
  const known = hiders.get(headers);
  if (known && known.enteredBy === enteredBy) return known.hider;
  const hider = hiderOf(headers, enteredBy);
  hiders.set(headers, { enteredBy, hider });
  return hider;
}

/** The same failure without a stored value in its words. */
function withoutValues(error: unknown, hide: Hider): unknown {
  if (!(error instanceof Error)) return new Error(hide.text(String(error)));
  const message = hide.text(error.message);
  if (message === error.message) return error;
  return error instanceof EgressError ? new EgressError(error.code, message, error.sent) : new Error(message);
}

export interface ConnectionResponse extends EgressResponse {
  /** How many bytes the server sent, up to the request's `maxBytes`. `body` has another length once a value was taken out. */
  bytes: number;
}

/**
 * Sends a request over a connection, with its stored headers.
 *
 * ⚠ THE ONLY WAY OVER A CONNECTION, FOR A REQUEST AND FOR ITS ANSWER. A server may repeat what it was sent, in an answer or in
 * the words of a refusal, and what a step gets is stored, shown and read by an AI. So the stored values are taken out here,
 * from the body, the headers and an error's words, before anything else sees them (`hidden-values.ts`). Nothing else sends
 * the stored headers (`connection-send.spec.ts` reads the source to hold that).
 *
 * ⚠ WHAT IS CUT IS CUT HERE, AFTER THE SEARCH: more than `maxBytes` is read, so that a value at the cut is seen whole. Nothing
 * says that a part of one is there, neither the body nor `bytes` nor `truncated` (`hidden-values.ts`). A later cut of the body
 * is safe: no whole value is in it any more, and what a value was replaced with depends on whole values only.
 *
 * `credentials: false` sends without them, to an address that is not the connection's own; its answer is searched the same.
 */
export async function sendOver(
  over: Stored, send: EgressSender, request: EgressRequest, { credentials = true }: { credentials?: boolean } = {},
): Promise<ConnectionResponse> {
  const stored = over.headers;
  const hide = hiderFor(over);
  let answer: EgressResponse;
  try {
    const headers = credentials ? { ...request.headers, ...stored } : request.headers;
    answer = await send({ ...request, headers, maxBytes: request.maxBytes + hide.beyond });
  } catch (error) {
    throw withoutValues(error, hide);
  }
  const shown = (value: string | string[] | undefined): string | string[] | undefined => {
    if (value === undefined) return value;
    return Array.isArray(value) ? value.map((one) => hide.text(one)) : hide.text(value);
  };
  return {
    ...answer,
    headers: Object.fromEntries(Object.entries(answer.headers).map(([name, value]) => [hide.text(name), shown(value)])),
    body: await hide.bytes(answer.body, request.maxBytes),
    bytes: Math.min(answer.body.length, request.maxBytes),
    truncated: answer.truncated || answer.body.length > request.maxBytes,
  };
}
