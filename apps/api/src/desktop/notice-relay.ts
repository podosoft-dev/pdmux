import { PERSONAL_NOTICE_KINDS } from "@pdmux/core";
import { z } from "zod";
import type { PersonalNoticeInput } from "../notifications/personal-feed";

const text = z.object({ title: z.string().max(400), body: z.string().max(1_000) });

/** A server feed item as the desktop accepts it: the server is trusted for its account, its shape is not. */
const serverNoticeSchema = z.object({
  id: z.string().min(1).max(64),
  kind: z.enum(PERSONAL_NOTICE_KINDS),
  at: z.string().max(40),
  hostId: z.string().max(64).nullable(),
  hostName: z.string().max(256).nullable(),
  session: z.object({ key: z.string().min(1).max(128), name: z.string().min(1).max(128), program: z.string().max(64).optional() }).nullable(),
  url: z.string().max(512),
  source: z.string().min(1).max(16).optional(),
  text: z.object({ en: text, ko: text }),
});

/** A run's page on the server; anything else in an approval's url is not relayed. */
const RUN_PATH = /^\/workflows\/runs\/[A-Za-z0-9-]{1,64}$/;

/**
 * A server approval as a desktop item. The server already gave it only to an account that may
 * answer it; its page is on the server, so the item says so (`opens: "server"`) and the desktop
 * opens it in the default browser.
 */
function relayedApproval(item: z.infer<typeof serverNoticeSchema>): PersonalNoticeInput | null {
  if (!RUN_PATH.test(item.url)) return null;
  return { id: item.id, at: item.at, kind: item.kind, hostId: null, hostName: null, session: null, url: item.url, opens: "server", text: item.text };
}

export const serverNoticePageSchema = z.object({
  items: z.array(z.unknown()).max(500),
  cursor: z.string().min(1).max(64),
});

/**
 * A server's feed item as an item of this desktop's feed, or null when it has no place here.
 *
 * The server's host id becomes the id of this desktop's mirror of that host (server id → sync
 * key → local host id), so a click opens the pane the desktop shows. The item keeps its id: the
 * local feed drops one it already has, so an item that arrives twice is shown once.
 *
 * An approval keeps the server's run page (`relayedApproval`). Dropped: an item about a host this
 * desktop does not mirror, another item with no session, and an item about one
 * of THIS desktop's own hosts (`ownKeys`). Its embedded API already produced that notice from
 * the agent it runs; when the same agent also reports to the server, relaying the server's copy
 * would call the person twice for one event.
 */
export function relayedNotice(raw: unknown, serverToKey: ReadonlyMap<string, string>, keyToLocal: ReadonlyMap<string, string>, ownKeys: ReadonlySet<string>): PersonalNoticeInput | null {
  const parsed = serverNoticeSchema.safeParse(raw);
  if (!parsed.success) return null;
  const item = parsed.data;
  if (item.kind === "workflow.approval.requested") return relayedApproval(item);
  if (!item.hostId || !item.session) return null;
  const key = serverToKey.get(item.hostId);
  if (!key || ownKeys.has(key)) return null;
  const local = keyToLocal.get(key);
  if (!local) return null;
  return {
    id: item.id,
    at: item.at,
    kind: item.kind,
    hostId: local,
    hostName: item.hostName,
    session: { key: item.session.key, name: item.session.name, ...(item.session.program ? { program: item.session.program } : {}) },
    url: "/terminals",
    ...(item.source ? { source: item.source } : {}),
    text: item.text,
  };
}
