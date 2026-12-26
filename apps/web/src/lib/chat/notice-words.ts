/** The words of a message's preview and notice, and of the number at a session. */
import { aiProgramName } from "@pdmux/core";
import type { HostView } from "#lib/dashboard/types.js";
import { fmt } from "#lib/i18n/index.js";
import type { Messages } from "#lib/i18n/messages.js";
import type { Preview } from "./notice-model";
import type { UnseenRow } from "./types";

type Copy = Messages["chatNotice"];

/** The AI program of the session as its host reports it, or the plain word. */
export function aiNameOf(hosts: readonly HostView[], row: Pick<UnseenRow, "hostId" | "backend" | "sessionKey">, copy: Copy): string {
  const session = hosts.find((host) => host.id === row.hostId)?.sessions?.find((one) => (row.backend === "native" ? one.sessionId : one.tmuxId) === row.sessionKey);
  const profile = session?.activity?.profile;
  return profile ? aiProgramName(profile) : copy.ai;
}

/** Who a card is from: the name, and what kind of thing came. */
export function previewHeading(preview: Pick<Preview, "row" | "line" | "ask">, aiName: string, copy: Copy): { from: string; about: string } {
  if (preview.ask) return { from: aiName, about: copy.asks };
  const line = preview.line;
  if (!line || line.kind !== "note") return { from: aiName, about: line?.kind === "answer" ? copy.answered : "" };
  const end = line.from;
  if (!end) return { from: copy.someSession, about: copy.note };
  if (end.kind !== "session") return { from: end.kind === "pdmux" ? "pdmux" : end.name, about: copy.note };
  if (end.hidden) return { from: copy.someSession, about: copy.note };
  return { from: end.name, about: end.hostLabel ? fmt(copy.noteFrom, { host: end.hostLabel }) : copy.note };
}

/** The accessible name of a chat button: what it is, how many are unseen, and that the AI waits. */
export function chatButtonName(mark: { count: number; waiting: boolean }, unseen: number, copy: Copy): string {
  const count = unseen === 1 ? copy.oneNew : unseen > 1 ? fmt(copy.manyNew, { n: unseen }) : "";
  return [copy.chat, count, mark.waiting ? copy.aiWaits : ""].filter(Boolean).join(", ");
}
