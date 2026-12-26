import type { TerminalClientFrame } from "@pdmux/protocol";
import { Transform } from "class-transformer";
import { IsUUID } from "class-validator";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A native session's id as its host reports it: in lower case.
 *
 * ⚠ EVERY PLACE THAT TAKES ONE FROM A CALLER PASSES IT THROUGH HERE. A UUID names the same session in any case, but its
 * switches, its lease, its limits and its shares are kept by the text. Behind that boundary, ids compare as they are.
 *
 * Only a UUID changes: anything else is not a native session's id, and is refused or not found as it was given.
 */
export function sessionIdOf(given: string): string {
  return UUID.test(given) ? given.toLowerCase() : given;
}

/** The key a caller gave beside a `backend`. ⚠ A TMUX KEY STAYS AS IT IS: case tells tmux sessions apart. */
export function sessionKeyFrom(backend: "native" | "tmux", given: string): string {
  return backend === "native" ? sessionIdOf(given) : given;
}

/** A body's field that holds a native session's id: `IsUUID`, read in the one spelling. */
export function IsSessionId(): PropertyDecorator {
  const valid = IsUUID();
  const read = Transform(({ value }: { value: unknown }) => (typeof value === "string" ? sessionIdOf(value) : value));
  return (target, property) => {
    valid(target, property);
    read(target, property);
  };
}

/** A browser's terminal frame, with the native session it names in the one spelling. */
export function withSessionId(frame: TerminalClientFrame): TerminalClientFrame {
  if (frame.type === "session-control") return { ...frame, sessionId: sessionIdOf(frame.sessionId) };
  if (frame.type !== "open" || frame.target.sessionId === undefined) return frame;
  return { ...frame, target: { ...frame.target, sessionId: sessionIdOf(frame.target.sessionId) } };
}
