/**
 * The labels and the status of an `issue.update` once its templates are filled in, held to the rules a value written into the
 * definition is held to. Looked at before anything is sent, so that a wrong one changes nothing.
 */
import { ISSUE_LABEL_PATTERN, ISSUE_STATUS_PATTERN, type RenderedNode } from "@pdmux/core";

export interface FilledChange {
  addLabels: string[];
  removeLabels: string[];
  status: string | null;
}

type Filled = { ok: true; change: FilledChange } | { ok: false; code: string; message: string };

/**
 * ⚠ A PART THAT CAME OUT EMPTY REFUSES THE WHOLE VALUE: `team-` is a label too, and not the one that was meant. ⚠ The message never
 * holds the value, which may be somebody's words: it says which setting and what is wrong with it.
 */
export function filledChange(rendered: RenderedNode): Filled {
  const change: FilledChange = { addLabels: [], removeLabels: [], status: null };
  for (const { field, value, emptyParts } of rendered.fields) {
    const list = /^(addLabels|removeLabels)\.\d+$/.exec(field)?.[1];
    if (list !== "addLabels" && list !== "removeLabels" && field !== "status") continue;
    const code = field === "status" ? "ISSUE_STATUS_INVALID" : "ISSUE_LABEL_INVALID";
    if (value.trim() === "" || (emptyParts ?? 0) > 0) return { ok: false, code, message: `${field} is empty, or a part of it is, once filled in; nothing was sent` };
    if (field === "status") {
      if (!ISSUE_STATUS_PATTERN.test(value)) return { ok: false, code, message: "status, once filled in, is not one line of 1 to 100 characters; nothing was sent" };
      change.status = value;
    } else if (list === "addLabels" || list === "removeLabels") {
      if (!ISSUE_LABEL_PATTERN.test(value)) {
        return { ok: false, code, message: `${field}, once filled in, is not a label: 1 to 100 characters on one line, without a comma, a quote or a backslash, and no space at either end; nothing was sent` };
      }
      change[list].push(value);
    }
  }
  if (change.addLabels.some((label) => change.removeLabels.includes(label))) {
    return { ok: false, code: "ISSUE_LABEL_CONFLICT", message: "A label is both added and removed once filled in; nothing was sent" };
  }
  return { ok: true, change };
}
