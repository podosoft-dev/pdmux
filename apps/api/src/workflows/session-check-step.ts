import { CHECK_REASONS, sessionCheckBranch, type CheckVerdict, type SessionCheckBranch, type SessionCheckRule } from "@pdmux/core";
import type { SessionCheckResult } from "@pdmux/protocol";

import type { SessionCheckRequest } from "../agents/agent-check.service";

/** Seconds a host has for a check when the node does not say: git's own limits fit inside. */
export const CHECK_DEFAULT_TIMEOUT_SEC = 30;

/** The codes the agent answers when it checked nothing, and whether trying again may help. */
const CHECK_RETRYABLE = new Set(["HOST_OFFLINE", "AGENT_BUSY"]);

/**
 * The frame's body for a `session.check` node: the session the run holds, the request the
 * `since` step sent, and the rules as the node stores them (the definition was checked when it
 * was saved, and the contract checks the frame again before it leaves).
 */
export function checkRequest(
  config: Record<string, unknown>,
  session: { backend: "native" | "tmux"; sessionKey: string },
  since: string | undefined,
): SessionCheckRequest {
  const seconds = typeof config.timeoutSec === "number" ? config.timeoutSec : CHECK_DEFAULT_TIMEOUT_SEC;
  return {
    backend: session.backend,
    ...(session.backend === "native" ? { sessionId: session.sessionKey } : { tmuxId: session.sessionKey }),
    ...(since ? { since } : {}),
    rules: checkRules(config),
    timeoutMs: seconds * 1000,
  };
}

/** The node's rules, as stored. */
export function checkRules(config: Record<string, unknown>): SessionCheckRule[] {
  return Array.isArray(config.rules) ? (config.rules as SessionCheckRule[]) : [];
}

export type CheckOutcome =
  | { kind: "branch"; branch: SessionCheckBranch; output: Record<string, unknown> }
  | { kind: "fail"; code: string; message: string; retry: "auto" | "policy" | "never"; output?: Record<string, unknown> };

/**
 * What a check's answer means for its step. `ok` picks a branch from the verdicts; anything
 * else checked nothing and fails the step.
 *
 * ⚠ ONLY VERDICTS ARE KEPT: rule id, passed, a reason from the contract's list and a count. A
 * reason this server does not know is kept as `unknown` rather than as whatever text came,
 * so the step's output holds nothing the agent could have filled with the session's words.
 */
export function checkOutcome(rules: readonly { id: string }[], result: SessionCheckResult & { sent: boolean }): CheckOutcome {
  if (result.code !== "ok") {
    const retry = CHECK_RETRYABLE.has(result.code) ? "auto" : result.code === "AGENT_SILENT" ? "policy" : "never";
    const message = result.code === "SESSION_NOT_FOUND" ? "The session is no longer on the host" : result.message || result.code;
    return { kind: "fail", code: result.code === "AGENT_SILENT" ? "CHECK_UNANSWERED" : result.code, message, retry };
  }
  const ids = new Set(rules.map((rule) => rule.id));
  const verdicts: CheckVerdict[] = result.verdicts
    .filter((verdict) => ids.has(verdict.id))
    .map((verdict) => ({
      id: verdict.id,
      passed: verdict.passed,
      reason: CHECK_REASONS.includes(verdict.reason) ? verdict.reason : "unknown",
      ...(verdict.count !== undefined ? { count: verdict.count } : {}),
    }));
  const branch = sessionCheckBranch(rules, verdicts);
  return { kind: "branch", branch, output: { branch, passed: verdicts.filter((verdict) => verdict.passed).length, verdicts } };
}

/** How a check that ended on a branch with no edge fails instead: what was found, in counts. */
export function checkFailure(branch: Exclude<SessionCheckBranch, "pass">, output: Record<string, unknown>): { code: string; message: string } {
  const verdicts = Array.isArray(output.verdicts) ? (output.verdicts as CheckVerdict[]) : [];
  const failed = verdicts.filter((verdict) => !verdict.passed).map((verdict) => `${verdict.id} (${verdict.reason})`);
  if (branch === "no-record") return { code: "CHECK_NO_RECORD", message: `The host has no record to check ${failed.join(", ")} against` };
  return { code: "CHECK_FAILED", message: `The check did not pass: ${failed.join(", ") || "a rule had no verdict"}` };
}
