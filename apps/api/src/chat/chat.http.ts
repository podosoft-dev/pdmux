import { Elysia } from "elysia";

import { apiKeyOfSession } from "../auth/api-key-policy";
import type { AuthSession } from "../auth/auth.service";
import { AppException } from "../common/app-exception";
import { dto } from "../common/dto";
import { refuseUnstorableInput } from "../common/refuse-unstorable-input";
import { assertStorable } from "../common/text-cut";
import type { AppPlugin } from "../core/services";
import { noticeLocale } from "../notifications/notice-copy";
import { sessionFor } from "../pdmux/pdmux.http";
import { PDMUX } from "../pdmux/pdmux.services";
import { sharesFor } from "../shares/shares.http";
import { sessionKeyFrom } from "../terminal/session-id";
import { ChatService, type SeenTimes, type SessionName } from "./chat.service";
import { ChatSeenAllDto, ChatSeenDto, ChatSessionDto, type ChatSessionNameDto, ChatSessionsDto, ChatUnseenDto } from "./dto/chat.dto";

function momentOf(given: string): Date {
  const moment = new Date(given);
  if (Number.isNaN(moment.getTime())) throw new AppException("VALIDATION_ERROR", "Give a time as an answer gave it, such as 2026-12-18T10:00:00.000Z.", 400);
  return moment;
}

/** Exactly one of the two ways of naming a session. */
function sessionName({ chat, hostId, backend, sessionKey, endedAt }: ChatSessionNameDto): SessionName {
  const named = [hostId, backend, sessionKey].filter((part) => part !== undefined).length;
  if (chat !== undefined ? named > 0 || endedAt !== undefined : named < 3) {
    throw new AppException("VALIDATION_ERROR", "Give either chat, or hostId, backend and sessionKey", 400);
  }
  if (chat !== undefined) return { chat: chat.toLowerCase() };
  return { hostId: hostId!.toLowerCase(), backend: backend!, sessionKey: sessionKeyFrom(backend!, sessionKey!), ...(endedAt !== undefined ? { endedAt: momentOf(endedAt) } : {}) };
}

/** One time for notes and answers, or a time for either or each. */
function seenTimes({ at, notesAt, answersAt }: ChatSeenDto): Date | SeenTimes {
  const own = notesAt !== undefined || answersAt !== undefined;
  if (at !== undefined ? own : !own) throw new AppException("VALIDATION_ERROR", "Give either at, or one or both of notesAt and answersAt", 400);
  if (at !== undefined) return momentOf(at);
  return { ...(notesAt !== undefined ? { notesAt: momentOf(notesAt) } : {}), ...(answersAt !== undefined ? { answersAt: momentOf(answersAt) } : {}) };
}

/**
 * What a person has not seen of the sessions' messages, and the list of those sessions. ⚠ PEOPLE ONLY, reads
 * included: what somebody has seen is about their eyes, and no API key of any tier has them.
 */
export const chatPlugin: AppPlugin = (context) => {
  const pdmux = context.services.resolve(PDMUX);
  const service = new ChatService(
    pdmux.dataSource, pdmux.conversations,
    async (organizationId) => (await pdmux.fleetSettings.resolve(organizationId)).sessionNoteRetentionDays,
    pdmux.hostEvents,
  );

  const person = async (request: Request): Promise<{ session: AuthSession; hosts: string[] }> => {
    const session = await sessionFor(pdmux, request);
    if (session.apiKey || apiKeyOfSession(session)) throw new AppException("FORBIDDEN", "Only a person signed in through the browser can use this", 403);
    const shares = sharesFor(context, pdmux);
    const [hosts, sessions] = [await shares.sharedHosts(session), await shares.sharedSessions(session)];
    return { session, hosts: [...new Set([...hosts, ...sessions].map((entry) => entry.hostId))] };
  };

  return new Elysia({ name: "pdmux.chat.http" })
    .onBeforeHandle(() => pdmux.database.assertReady())
    .onBeforeHandle(refuseUnstorableInput)
    .get("/chat/unseen", async ({ request, query }) => {
      const { session, hosts } = await person(request);
      const { locale } = dto(ChatUnseenDto, query);
      return service.unseen(session, hosts, locale !== undefined ? noticeLocale(locale) : undefined);
    })
    .get("/chat/sessions", async ({ request, query }) => {
      const { session, hosts } = await person(request);
      const { locale, ...options } = dto(ChatSessionsDto, query);
      return service.sessions(session, hosts, { ...options, ...(locale !== undefined ? { locale: noticeLocale(locale) } : {}) });
    })
    .get("/chat/session", async ({ request, query }) => {
      const { session, hosts } = await person(request);
      const given = dto(ChatSessionDto, query);
      return service.session(session, hosts, sessionName(given), given.locale !== undefined ? { locale: noticeLocale(given.locale) } : {});
    })
    .put("/chat/seen", async ({ request, body }) => {
      const { session, hosts } = await person(request);
      const given = dto(ChatSeenDto, body);
      // The hook above reads the query; a body's text goes into a query too.
      assertStorable({ ...given });
      return service.see(session, hosts, sessionName(given), seenTimes(given));
    })
    .put("/chat/seen-all", async ({ request, body }) => {
      const { session, hosts } = await person(request);
      return service.seeAll(session, hosts, momentOf(dto(ChatSeenAllDto, body).at));
    });
};
