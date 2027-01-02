import { Type } from "class-transformer";
import { IsIn, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min, MinLength } from "class-validator";
import { Elysia } from "elysia";
import { apiKeyOfSession } from "../auth/api-key-policy";
import type { AuthSession } from "../auth/auth.service";
import { AppException } from "../common/app-exception";
import { dto } from "../common/dto";
import { refuseUnstorableInput } from "../common/refuse-unstorable-input";
import type { AppPlugin } from "../core/services";
import { assertCanManageFleet, resolveScopeId } from "../fleet/session-scope";
import { permissionAudit, type HeldPermission, type PermissionRefusal } from "../key-permissions/key-permissions.service";
import { sessionFor } from "../pdmux/pdmux.http";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { sharesFor } from "../shares/shares.http";
import { sessionKeyFrom } from "../terminal/session-id";
import type { Provider } from "./conversation.entity";
import { MAX_CONVERSATION_DAYS, MESSAGES_PAGE } from "./retention";

class ConnectDto {
  @IsUUID()
  hostId!: string;

  @IsIn(["native", "tmux"])
  backend!: "native" | "tmux";

  @IsString()
  @MinLength(1)
  @MaxLength(64)
  sessionKey!: string;

  @IsIn(["claude", "codex", "opencode"])
  provider!: Provider;
}

class RetentionDto {
  @IsInt()
  @Min(1)
  @Max(MAX_CONVERSATION_DAYS)
  days!: number;
}

class PageDto {
  @IsOptional()
  @IsUUID()
  before?: string;

  /** Messages in the page; `MESSAGES_PAGE` without it. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MESSAGES_PAGE)
  limit?: number;
}

class TakeBackDto {
  @IsOptional()
  @IsIn(["waiting"])
  expect?: "waiting";
}

/** The session a caller names to connect, as it is kept: its host and its id in one spelling. */
export function connectTarget<T extends Pick<ConnectDto, "hostId" | "backend" | "sessionKey">>(target: T): T {
  return { ...target, hostId: target.hostId.toLowerCase(), sessionKey: sessionKeyFrom(target.backend, target.sessionKey) };
}

/** How a key without `conversations:use` is refused, over REST and MCP alike. */
export const CONVERSATIONS_NEED_PERSON: PermissionRefusal = {
  code: "API_KEY_FORBIDDEN", message: "Conversations require a signed-in person", status: 403, details: { reason: "surface" },
};

/** Who asks: a person, or a key of theirs and the permission that lets it. */
export interface ConversationCaller {
  session: AuthSession;
  used: HeldPermission | null;
}

/**
 * Every conversation route, reads included, is for a signed-in person or an API key of theirs with `conversations:use`.
 * What that key then reaches is the scope it was made in, which the service judges as for any session.
 */
export async function conversationCaller(pdmux: PdmuxServices, request: Request): Promise<ConversationCaller> {
  const session = await sessionFor(pdmux, request);
  const { apiKey, user } = session;
  if (apiKey) {
    const key = { keyId: apiKey.keyId, name: apiKey.name ?? null, userId: user.id, tier: apiKey.tier };
    return { session, used: await pdmux.keyPermissions.require(key, "conversations:use", CONVERSATIONS_NEED_PERSON) };
  }
  // A key with no tier to judge it by holds no permission.
  if (apiKeyOfSession(session)) {
    const { code, message, status, details } = CONVERSATIONS_NEED_PERSON;
    throw new AppException(code, message, status, details);
  }
  return { session, used: null };
}

/** What a key changed, named with its permission; a person's own changes of these are not audited. */
async function keyChanged(pdmux: PdmuxServices, request: Request, { session, used }: ConversationCaller, action: string, target: { type: string; id: string; metadata?: Record<string, unknown> }): Promise<void> {
  if (!used) return;
  await pdmux.audit.recordRequest(action, request, session, { ...target, metadata: { ...target.metadata, ...permissionAudit(used) } });
}

async function keyRead(pdmux: PdmuxServices, { session, used }: ConversationCaller): Promise<void> {
  if (used && session.apiKey) await pdmux.conversations.noteKeyRead(session.user.id, { id: session.apiKey.keyId, name: session.apiKey.name ?? null }, used);
}

export const conversationsPlugin: AppPlugin = (context) => {
  const pdmux = context.services.resolve(PDMUX);
  const service = pdmux.conversations;
  return new Elysia({ name: "pdmux.conversations" })
    .onBeforeHandle(() => pdmux.database.assertReady())
    .onBeforeHandle(refuseUnstorableInput)
    .get("/conversations", async ({ request }) => {
      const caller = await conversationCaller(pdmux, request);
      const shares = sharesFor(context, pdmux);
      const hosts = await shares.sharedHosts(caller.session);
      const sessions = await shares.sharedSessions(caller.session);
      const listed = await service.list(caller.session, [...new Set([...hosts, ...sessions].map((entry) => entry.hostId))]);
      await keyRead(pdmux, caller);
      return listed;
    })
    .post("/conversations", async ({ request, body }) => {
      const caller = await conversationCaller(pdmux, request);
      const target = dto(ConnectDto, body);
      const conversation = await service.connect(caller.session, connectTarget(target));
      await keyChanged(pdmux, request, caller, "conversation.connect", { type: "conversation", id: conversation.id, metadata: { hostId: conversation.hostId } });
      return { conversation };
    })
    .get("/conversations/:id", async ({ request, params, query }) => {
      const caller = await conversationCaller(pdmux, request);
      const { before, limit } = dto(PageDto, query);
      const detail = await service.detail(caller.session, params.id, before, limit);
      await keyRead(pdmux, caller);
      return detail;
    })
    .delete("/conversations/:id/outgoing/:outgoingId", async ({ request, params, query }) => {
      const caller = await conversationCaller(pdmux, request);
      const done = await service.removeOutgoing(caller.session, params.id, params.outgoingId, dto(TakeBackDto, query).expect);
      // The dispatch's own audit row (`TAKEN_BACK`) names who sent it, which can be the person or another key of theirs.
      await keyChanged(pdmux, request, caller, "conversation.outgoing.remove", { type: "conversation", id: params.id, metadata: { dispatchId: params.outgoingId } });
      return done;
    })
    .post("/conversations/:id/disconnect", async ({ request, params }) => {
      const caller = await conversationCaller(pdmux, request);
      const done = await service.disconnect(caller.session, params.id);
      await keyChanged(pdmux, request, caller, "conversation.disconnect", { type: "conversation", id: params.id });
      return done;
    })
    .put("/conversations/retention", async ({ request, body }) => {
      const caller = await conversationCaller(pdmux, request);
      assertCanManageFleet(caller.session);
      const { days } = dto(RetentionDto, body);
      const done = await service.setRetention(caller.session, days);
      await keyChanged(pdmux, request, caller, "conversation.retention", { type: "organization", id: resolveScopeId(caller.session), metadata: { days } });
      return done;
    });
};
