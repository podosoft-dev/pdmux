/**
 * The @ tags of the chat's box: what is being looked for, what can be picked and who receives. Pure.
 *
 * ⚠ A TAG NAMES ITS SESSION BY HOST, ID AND BIRTH, never by its name: two hosts have sessions of one name, and tmux gives an
 * id again. A tag of a whole host names nobody: who receives is asked as it is sent.
 */
import { cleanNoteText, noteTextProblem } from "@pdmux/core";
import { validPrompt, type Summary } from "#lib/conversations/model.js";
import type { HostView } from "#lib/dashboard/types.js";
import { isTeamEntry, mayOperate, sharingOf } from "#lib/team-shares/list-origin.js";
import { chatKey, chatRef } from "./model";
import type { ChatRef } from "./types";

/** A session with the words a person knows it by. */
export interface Named extends ChatRef {
  name: string;
  host: string;
  /** When it was created, where its host says so. */
  born?: number;
}
export type SessionTag = Named & { kind: "session" };
export interface HostTag {
  kind: "host";
  hostId: string;
  host: string;
}
export type Tag = SessionTag | HostTag;

/**
 * A session that can be written to: into the AI's chat `ai`, or as a note without one. ⚠ NOT `chat`: that names a session that
 * ended (`chatKey`).
 */
export interface Receiver extends Named {
  ai?: string;
}

/** What is known of the fleet at one moment. */
export interface Known {
  hosts: readonly HostView[];
  chats: readonly Summary[];
  /** A person turned the session's notes off. */
  muted(ref: ChatRef): boolean;
}

export interface Choice {
  tag: Tag;
  /** How many sessions it reaches now. */
  receivers: number;
  /** A workflow uses the session. */
  inRun: boolean;
}

/** The `@` word the caret is in: `text` is what stands between the two, `from` and `to` are the whole word. */
export interface Query {
  from: number;
  to: number;
  text: string;
}

/** ⚠ Only at the start of a word: `me@example.com` is an address. */
const WRITTEN = /(?:^|[\s([{"'「])@(\S*)$/u;

export function queryAt(text: string, caret: number): Query | null {
  const match = WRITTEN.exec(text.slice(0, caret));
  if (!match) return null;
  const word = match[1] ?? "";
  const rest = /^\S*/.exec(text.slice(caret))?.[0] ?? "";
  return { from: caret - word.length - 1, to: caret + rest.length, text: word };
}

/** The text once that word became a tag. */
export function withoutQuery(text: string, { from, to }: Query): { text: string; caret: number } {
  const before = text.slice(0, from);
  const after = text.slice(to);
  const doubled = after.startsWith(" ") && (before === "" || /\s$/.test(before));
  return { text: before + (doubled ? after.slice(1) : after), caret: from };
}

/** ⚠ With the creation time: a tmux id is given again, and both sessions can stand in one list. */
export const tagKey = (tag: Tag): string => (tag.kind === "host" ? `host ${tag.hostId}` : `${chatKey(tag)} ${tag.born ?? ""}`);
const isSame = (a: Named, b: Named): boolean => chatKey(a) === chatKey(b) && (a.born === undefined || b.born === undefined || a.born === b.born);
export const isTaken = (tags: readonly Tag[], tag: Tag): boolean =>
  tags.some((one) => (one.kind === "host" ? tag.kind === "host" && one.hostId === tag.hostId : tag.kind === "session" && isSame(one, tag)));
export const sessionTag = ({ hostId, backend, sessionKey, name, host, born }: Named): SessionTag =>
  ({ kind: "session", hostId, backend, sessionKey, name, host, ...(born === undefined ? {} : { born }) });

/** The name of a session that a workflow opened for itself (`session-open.ts` of the API). */
const OPENED = /^flow-[0-9a-f]{16}$/;

interface Found {
  receiver: Receiver;
  inRun: boolean;
}

/** The sessions of a host that can be written to. The server judges every send again. */
function found(host: HostView, { chats, muted }: Known): Found[] {
  const sharing = sharingOf(host);
  if (!mayOperate(sharing)) return [];
  return (host.sessions ?? []).flatMap((session): Found[] => {
    const ref = chatRef({ ...session, backend: session.backend ?? "tmux", hostId: host.id });
    if (!ref) return [];
    const chat = chats.find((one) => one.connected && one.hostId === ref.hostId && one.backend === ref.backend && one.sessionKey === ref.sessionKey);
    // A note never leaves its organization, and a team's host is another one's.
    if (!chat && (isTeamEntry(sharing) || muted(ref))) return [];
    const receiver: Receiver = {
      ...ref, name: session.name, host: host.label,
      ...(session.createdAt === undefined ? {} : { born: session.createdAt }), ...(chat ? { ai: chat.id } : {}),
    };
    return [{ receiver, inRun: !!session.automation?.lease?.run || OPENED.test(session.name) }];
  });
}

const folded = (text: string): string => text.normalize("NFC").toLowerCase();

/**
 * What `query` leaves: each host as a whole, then its sessions; the host `first` before the others. What
 * carries the query in its own name comes before a session that is here for its host's name alone: the list
 * is short on a phone, and the one that was named must not be under its end.
 */
export function choices(known: Known, query: string, first: string): Choice[] {
  const words = folded(query).split(/[/@]/).filter(Boolean);
  const fits = (...names: string[]): boolean => {
    const text = folded(names.join(" "));
    return words.every((word) => text.includes(word));
  };
  const hosts = [...known.hosts.filter((host) => host.id === first), ...known.hosts.filter((host) => host.id !== first)];
  const rows = hosts.flatMap((host) => {
    const all = found(host, known);
    const receivers = all.filter((one) => !one.inRun).length;
    const whole: Choice[] = receivers > 0 && fits(host.label) ? [{ tag: { kind: "host", hostId: host.id, host: host.label }, receivers, inRun: false }] : [];
    const each = all.filter((one) => fits(one.receiver.name, host.label));
    return [...whole, ...each.map((one): Choice => ({ tag: sessionTag(one.receiver), receivers: 1, inRun: one.inRun }))];
  });
  const named = ({ tag }: Choice): boolean => fits(tag.kind === "host" ? tag.host : tag.name);
  return [...rows.filter(named), ...rows.filter((row) => !named(row))];
}

/** The same session, able to receive now; null when it ended, another has its id or it takes nothing. */
export function receiverOf(of: Named, known: Known): Receiver | null {
  const host = known.hosts.find((one) => one.id === of.hostId);
  return (host && found(host, known).find((one) => isSame(one.receiver, of))?.receiver) ?? null;
}

/** Everybody the tags reach, each once; `gone` are the tagged sessions that cannot receive, `empty` the hosts where nobody can. */
export function resolve(tags: readonly Tag[], known: Known): { to: Receiver[]; gone: Named[]; empty: HostTag[] } {
  const to = new Map<string, Receiver>();
  const gone: Named[] = [];
  const empty: HostTag[] = [];
  for (const tag of tags) {
    if (tag.kind === "host") {
      const host = known.hosts.find((one) => one.id === tag.hostId);
      const all = host ? found(host, known).filter((one) => !one.inRun) : [];
      if (all.length === 0) empty.push(tag);
      for (const { receiver } of all) to.set(chatKey(receiver), receiver);
      continue;
    }
    const now = receiverOf(tag, known);
    if (now) to.set(chatKey(now), now);
    else gone.push(tag);
  }
  return { to: [...to.values()], gone, empty };
}

/** Whether every one of them can take the text: a note holds less than a prompt, and a prompt is no command. */
export function takes(text: string, to: readonly Receiver[]): boolean {
  return (!to.some((one) => one.ai) || validPrompt(text)) && (to.every((one) => one.ai) || noteTextProblem(cleanNoteText(text)) === null);
}
