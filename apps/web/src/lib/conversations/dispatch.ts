import { ApiError } from "@podosoft/podokit-api-client";
import { conversationsApi as api } from "./api";
import { delivery, type Dispatch } from "./model";

export type Result = "done" | "stale" | "refused" | "uncertain" | "intervened" | "leased" | "duplicate" | "automation" | "full";

export const disabled = new Set(["AUTOMATION_DISABLED", "AUTOMATION_PAUSED", "SESSION_AUTOMATION_OFF"]);

export function failure(cause: unknown): Result {
  if (!(cause instanceof ApiError) || cause.statusCode < 400 || cause.statusCode >= 500) return "uncertain";
  if (disabled.has(cause.code)) return "automation";
  if (cause.code === "CONVERSATION_DUPLICATE") return "duplicate";
  if (cause.code === "CONVERSATION_QUEUE_FULL") return "full";
  if (cause.code.includes("ASK") || cause.code.includes("STALE")) return "stale";
  if (cause.code.includes("LEASE")) return "leased";
  if (/DRAFT|INPUT|CHANGED|INTERVEN|TYPED|BUSY/.test(cause.code)) return "intervened";
  return "refused";
}

/** Poll only the receipt. Losing a response must never cause another prompt. */
export async function receipt(first: Dispatch, active: () => boolean): Promise<Result> {
  let item = first;
  for (let attempt = 0; attempt < 20; ++attempt) {
    const result = delivery(item);
    if (result === "refused") {
      if (item.code && disabled.has(item.code)) return "automation";
      if (item.code?.includes("LEASE")) return "leased";
      if (item.code?.includes("ASK")) return "stale";
      return "refused";
    }
    if (result !== "pending") return result;
    await new Promise((resolve) => setTimeout(resolve, 1000));
    if (!active()) return "uncertain";
    try {
      item = (await api.dispatch(first.id)).dispatch;
    } catch {
      return "uncertain";
    }
  }
  return "uncertain";
}
