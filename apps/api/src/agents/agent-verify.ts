/**
 * The non-registering dial, and the budget that keeps it cheap.
 *
 * WHY IT EXISTS AT ALL: a remote update proves the candidate binary can connect
 * BEFORE it commits the swap — the running agent execs `<candidate> verify` and
 * waits for a real `welcome`. Dialling normally would be self-defeating: the
 * gateway keeps one socket per host and `AgentRegistryService.register` closes
 * the previous one with code 4000, which invalidates every PTY that host has
 * open. The candidate's proof would therefore cause exactly the outage the
 * verify-then-commit design exists to avoid, during an update that may then be
 * refused anyway.
 *
 * WHAT THE FLAG BUYS, PRECISELY: the connection is authenticated exactly as a
 * normal one (same token, same disabled-host rule) and is answered with the same
 * `welcome` — so it proves the same things — but it is not registered, not
 * tracked, not swept, and leaves no trace on the host row. The agent's own
 * `Probe` never sends `hello`, so there is nothing to write even if we wanted to;
 * skipping `applyHello` is belt and braces against a future candidate that does.
 *
 * ⚠ THE FLAG IS CLIENT-CONTROLLED. Anything a caller can turn off by adding a
 * query parameter must not be a security control. That is why the *credential*
 * side of a dial (resolving the token, refusing a revoked one, stamping
 * `lastUsedAt`) is deliberately identical in both modes, and only the
 * *fleet-state* side (registry, host row, ack ledger) is skipped.
 */

import { HostBudget } from "./host-budget";

/** Query key carrying the mode. Mirrors `update.VerifyModeParam` in the agent. */
export const VERIFY_MODE_PARAM = "mode";
/** The one value that selects it. Mirrors `update.VerifyMode` in the agent. */
export const VERIFY_MODE_VALUE = "verify";

/**
 * Is this upgrade asking for the non-registering mode?
 *
 * Exact match, never a prefix or a case-fold: an unrecognised value must fall
 * through to a normal connection, because a typo that silently produced a
 * non-registering socket would look like an agent that connects and then never
 * appears — the hardest failure on this path to diagnose.
 */
export function isVerifyDial(query: URLSearchParams): boolean {
  return query.get(VERIFY_MODE_PARAM) === VERIFY_MODE_VALUE;
}

/** A verify dial costs a token resolution plus a config build (two queries). */
export const VERIFY_DIALS_PER_WINDOW = 30;
export const VERIFY_WINDOW_MS = 10 * 60_000;

/**
 * How many verify dials one host may make in a window.
 *
 * WHY IT NEEDS ITS OWN LIMITER: the global HTTP rate limiter does not cover a
 * WebSocket upgrade, which is handled by the native upgrade callback. Nothing else
 * on this path counts anything.
 *
 * WHY A LIMIT IS WARRANTED HERE AND NOT ON A NORMAL DIAL: a normal connection is
 * self-limiting, because the agent holds it open and its own reconnect backs
 * off. A verify dial is one shot and hangs up, so a host looping on a failing
 * update would make the server resolve a token and build a config as fast as it
 * can spawn processes. ⚠ The route asks twice for each dial (Elysia runs a
 * WebSocket's `beforeHandle` twice, measured), so thirty are fifteen dials in ten
 * minutes. That leaves room for the agent's updater, which allows three attempts per
 * thirty minutes, and for a person who runs `doctor` again and again while looking for
 * a fault: it dials this way too, and the two share the window. It is far below the
 * rate at which a loop would matter.
 *
 * Keyed by host, like every `HostBudget`.
 */
export class VerifyDialBudget extends HostBudget {
  constructor(limit: number = VERIFY_DIALS_PER_WINDOW, windowMs: number = VERIFY_WINDOW_MS) {
    super(limit, windowMs);
  }
}
