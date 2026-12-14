/** What the layout menu says when saving or renaming a layout fails, chosen by `error.code` only. */
import { ApiError } from "@podosoft/podokit-api-client";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import { LAYOUT_LABEL_MAX, LAYOUT_PRESETS_MAX } from "./layout-store.js";

export function layoutFailure(cause: unknown, t: Messages): string {
  const copy = t.dash.layouts;
  const code = cause instanceof ApiError ? cause.code : "";
  if (code === "LAYOUT_LABEL_TAKEN") return copy.nameTaken;
  if (code === "LAYOUT_LABEL_INVALID") return fmt(copy.nameInvalid, { max: LAYOUT_LABEL_MAX });
  if (code === "LAYOUT_LIMIT_REACHED") return fmt(copy.limit, { max: LAYOUT_PRESETS_MAX });
  if (code === "TEXT_NOT_STORABLE") return copy.nameNotStorable;
  return copy.failed;
}
