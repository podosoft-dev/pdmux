import { textLength } from "@pdmux/core";
import { Elysia } from "elysia";

import type { AuthSession } from "../auth/auth.service";
import { API_KEY_SURFACE_REFUSED, readsHostContent } from "../auth/key-surface";
import { claimSessionOf } from "../claims/claims.http";
import { AppException } from "../common/app-exception";
import { dto } from "../common/dto";
import { refuseUnstorableInput } from "../common/refuse-unstorable-input";
import type { AppPlugin } from "../core/services";
import { resolveScopeId } from "../fleet/session-scope";
import { noticeLocale } from "../notifications/notice-copy";
import { audit, sessionFor } from "../pdmux/pdmux.http";
import { PDMUX } from "../pdmux/pdmux.services";
import { NoteAcceptingDto, NoteAckDto, NoteExchangeDto, NoteExchangesDto, NoteSendDto, NoteSessionDto } from "./dto/note.dto";
import type { NoteSender } from "./session-notes.service";

/** A person sends as themselves; the rate limit counts by their account. */
function personOf(session: AuthSession): NoteSender {
  const user = session.user;
  const name = typeof user.name === "string" && user.name.length > 0 ? user.name : String(user.email ?? user.id);
  return { kind: "person", key: `person:${user.id}`, name };
}

/** ⚠ ISO 8601 HAS FORMS THAT ARE NO `Date` HERE (an hour without minutes, a week, `+09`), and the database fails on one. */
function momentOf(given: string): Date {
  const moment = new Date(given);
  if (Number.isNaN(moment.getTime())) throw new AppException("VALIDATION_ERROR", "Give a time as an answer gave it, such as 2026-12-18T10:00:00.000Z.", 400);
  return moment;
}

/**
 * Whether the caller reads notes' text. ⚠ ASKED BY NAME ON A GET: a read-tier key is refused every other
 * route here by its method alone, and would otherwise read what `POST /notes/read` keeps from it.
 */
function assertReadsNotes(session: AuthSession): void {
  if (!readsHostContent(session)) {
    throw new AppException(API_KEY_SURFACE_REFUSED, "Reading session notes needs an API key with the write tier.", 403, { reason: "tier" });
  }
}

/**
 * Session notes for people (`docs/SESSION-NOTES.md`): read what is waiting for a session,
 * leave it a note, mark notes read, and turn a session's notes off or on.
 *
 * ⚠ A PERSON'S NOTE IS NOT TERMINAL INPUT. Nothing here reaches a terminal or a lease: the
 * note waits until the program in the session reads it with `pdmux-agent note list`, so a
 * workflow holding the session goes on as it was (`[TC-PDCOORD-071]`).
 *
 * ⚠ A GET MARKS NOTHING READ: `readAt` says when the session read a note, or a person marked it for it.
 *
 * ⚠ THE TEXT IS NEVER AUDITED: a send records the session, kind and length.
 */
export const notesHttpPlugin: AppPlugin = (context) => {
  const pdmux = context.services.resolve(PDMUX);

  return new Elysia({ name: "pdmux.notes.http" })
    .onBeforeHandle(() => pdmux.database.assertReady())
    .onBeforeHandle(refuseUnstorableInput)
    .get("/notes", async ({ request }) => {
      const session = await sessionFor(pdmux, request);
      return { sessions: await pdmux.notes.counts(resolveScopeId(session)) };
    })
    .get("/notes/session", async ({ request, query }) => {
      const session = await sessionFor(pdmux, request);
      assertReadsNotes(session);
      const input = dto(NoteExchangeDto, query);
      return pdmux.notes.exchange(resolveScopeId(session), claimSessionOf(input), {
        ...(input.endedAt !== undefined ? { endedAt: momentOf(input.endedAt) } : {}),
        ...(input.at !== undefined ? { at: momentOf(input.at) } : {}),
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        ...(input.locale !== undefined ? { locale: noticeLocale(input.locale) } : {}),
      });
    })
    .get("/notes/exchanges", async ({ request, query }) => {
      const session = await sessionFor(pdmux, request);
      assertReadsNotes(session);
      const input = dto(NoteExchangesDto, query);
      return pdmux.notes.exchanges(resolveScopeId(session), {
        ...(input.q !== undefined ? { q: input.q } : {}),
        ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
        ...(input.locale !== undefined ? { locale: noticeLocale(input.locale) } : {}),
      });
    })
    .post("/notes/read", async ({ request, body }) => {
      const session = await sessionFor(pdmux, request);
      // A person sees the newest notes; older ones are counted in `more`.
      return pdmux.notes.read(resolveScopeId(session), claimSessionOf(dto(NoteSessionDto, body)), { newest: true });
    })
    .post("/notes", async ({ request, body }) => {
      const session = await sessionFor(pdmux, request);
      const input = dto(NoteSendDto, body);
      const ref = claimSessionOf(input);
      const note = await audit(pdmux, request, session, "note.send",
        () => pdmux.notes.send(resolveScopeId(session), ref, personOf(session), input.text),
        (sent) => ({ type: "session", id: `${ref.hostId}/${ref.backend}/${ref.sessionKey}`, metadata: { hostId: ref.hostId, kind: sent.kind, length: textLength(sent.text) } }));
      return { note };
    })
    .post("/notes/ack", async ({ request, body }) => {
      const session = await sessionFor(pdmux, request);
      const input = dto(NoteAckDto, body);
      const ref = claimSessionOf(input);
      if (input.all === true) {
        if (input.ids !== undefined) throw new AppException("VALIDATION_ERROR", "Give the notes' ids or all, not both.", 400);
        return { marked: await pdmux.notes.ackAll(resolveScopeId(session), ref) };
      }
      return { marked: await pdmux.notes.ack(resolveScopeId(session), ref, input.ids ?? []) };
    })
    .put("/notes/accepting", async ({ request, body }) => {
      const session = await sessionFor(pdmux, request);
      const input = dto(NoteAcceptingDto, body);
      const ref = claimSessionOf(input);
      return audit(pdmux, request, session, input.accepting ? "note.accept" : "note.mute",
        async () => {
          await pdmux.notes.setAccepting(resolveScopeId(session), ref, input.accepting);
          return { accepting: input.accepting };
        },
        () => ({ type: "session", id: `${ref.hostId}/${ref.backend}/${ref.sessionKey}`, metadata: { hostId: ref.hostId } }));
    });
};
