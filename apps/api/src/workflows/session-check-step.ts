import { CHECK_REASONS, ruleReadsInput, runVerdict, sessionCheckBranch, type CheckVerdict, type SessionCheckBranch, type SessionCheckRule } from "@pdmux/core";
import type { SessionCheckResult } from "@pdmux/protocol";

import type { SessionCheckRequest } from "../agents/agent-check.service";
import type { AgentFloor } from "./agent-floor";

/** Seconds a host has for a check when the node does not say: git's own limits fit inside. */
export const CHECK_DEFAULT_TIMEOUT_SEC = 30;

/** The codes the agent answers when it checked nothing, and whether trying again may help. */
const CHECK_RETRYABLE = new Set(["HOST_OFFLINE", "AGENT_BUSY"]);

/**
 * The frame's body for a `session.check` node: the session the run holds, the request the
 * `since` step sent, the request that took the run's note of the folder (`startNote`), and the
 * rules as the node stores them (the definition was checked when it was saved, and the
 * contract checks the frame again before it leaves).
 */
export function checkRequest(
  config: Record<string, unknown>,
  session: { backend: "native" | "tmux"; sessionKey: string },
  since: string | undefined,
  startNote?: string,
): SessionCheckRequest {
  return {
    backend: session.backend,
    ...(session.backend === "native" ? { sessionId: session.sessionKey } : { tmuxId: session.sessionKey }),
    ...(since ? { since } : {}),
    ...(startNote ? { startNote } : {}),
    rules: checkRules(config),
    timeoutMs: checkLimitMs(config),
  };
}

/** How long the host may take over a `session.check`. */
export function checkLimitMs(config: Record<string, unknown>): number {
  return (typeof config.timeoutSec === "number" ? config.timeoutSec : CHECK_DEFAULT_TIMEOUT_SEC) * 1000;
}

/** The node's rules, as stored. */
export function checkRules(config: Record<string, unknown>): SessionCheckRule[] {
  return Array.isArray(config.rules) ? (config.rules as SessionCheckRule[]) : [];
}

/** The agent a check's rules need: one that reads conditions on a call's input when a rule has any. */
export function checkFloor(rules: readonly { input?: unknown }[]): AgentFloor {
  return rules.some(ruleReadsInput) ? "checkInput" : "sessionCheck";
}

export type CheckOutcome =
  | { kind: "branch"; branch: SessionCheckBranch; output: Record<string, unknown> }
  | { kind: "fail"; code: string; message: string; retry: "auto" | "policy" | "never"; output?: Record<string, unknown> };

/**
 * What a check's answer means for its step. `ok` picks a branch from the verdicts; anything
 * else checked nothing and fails the step.
 *
 * ⚠ ONLY VERDICTS ARE KEPT: rule id, passed, a reason from the contract's list, a count and the
 * run's own commits (`own`, a count; absent from an agent that predates it). A
 * reason this server does not know is kept as `unknown` rather than as whatever text came,
 * so the step's output holds nothing the agent could have filled with the session's words.
 *
 * ⚠ AN OLDER AGENT ANSWERS A `run` RULE FOR THE WHOLE FOLDER. It does not know the scope and
 * says `clean` or `dirty`, which a newer one never says for it; both agents report the same
 * version, so the answer is how to tell. It stands in, marked: `dirty` fails, `clean` is not a
 * pass (`runVerdict`).
 */
export function checkOutcome(rules: readonly { id: string; kind?: unknown; test?: unknown; scope?: unknown }[], result: SessionCheckResult & { sent: boolean }, options: { dryRun?: boolean } = {}): CheckOutcome {
  if (result.code !== "ok") {
    const retry = CHECK_RETRYABLE.has(result.code) ? "auto" : result.code === "AGENT_SILENT" ? "policy" : "never";
    const message = result.code === "SESSION_NOT_FOUND" ? "The session is no longer on the host" : result.message || result.code;
    return { kind: "fail", code: result.code === "AGENT_SILENT" ? "CHECK_UNANSWERED" : result.code, message, retry };
  }
  const ids = new Set(rules.map((rule) => rule.id));
  const byId = new Map(rules.map((rule) => [rule.id, rule] as const));
  const verdicts: CheckVerdict[] = result.verdicts
    .filter((verdict) => ids.has(verdict.id))
    .map((verdict) =>
      runVerdict(
        byId.get(verdict.id),
        {
          id: verdict.id,
          passed: verdict.passed,
          reason: CHECK_REASONS.includes(verdict.reason) ? verdict.reason : "unknown",
          ...(verdict.count !== undefined ? { count: verdict.count } : {}),
          ...(verdict.own !== undefined ? { own: verdict.own } : {}),
        },
        options.dryRun === true,
      ),
    );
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
