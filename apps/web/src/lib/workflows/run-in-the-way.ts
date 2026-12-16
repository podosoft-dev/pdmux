/** Which run a refusal says to wait for, so the message can link to it. */
import { ApiError } from "@podosoft/podokit-api-client";
import { RUN_ID } from "./continue-failure";

/** The refusals that name the runs in the way, as `details.runs: [{ runId }]`. */
const NAMES_RUNS = new Set(["RUN_LIMIT_REACHED", "GROUP_BUSY"]);

/** The first run a refusal names; null when it names none. */
export function runInTheWay(cause: unknown): string | null {
  if (!(cause instanceof ApiError) || !NAMES_RUNS.has(cause.code)) return null;
  const details: unknown = cause.details;
  if (typeof details !== "object" || details === null || !("runs" in details) || !Array.isArray(details.runs)) return null;
  const first: unknown = details.runs[0];
  return typeof first === "object" && first !== null && "runId" in first && typeof first.runId === "string" && RUN_ID.test(first.runId) ? first.runId : null;
}
