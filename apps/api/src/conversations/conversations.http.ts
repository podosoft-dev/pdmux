import { IsIn, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min, MinLength } from "class-validator";
import { Elysia } from "elysia";
import { apiKeyOfSession } from "../auth/api-key-policy";
import type { AuthSession } from "../auth/auth.service";
import { AppException } from "../common/app-exception";
import { dto } from "../common/dto";
import { refuseUnstorableInput } from "../common/refuse-unstorable-input";
import type { AppPlugin } from "../core/services";
import { assertCanManageFleet } from "../fleet/session-scope";
import { sessionFor } from "../pdmux/pdmux.http";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { sharesFor } from "../shares/shares.http";
import type { Provider } from "./conversation.entity";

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
  @Max(365)
  days!: number;
}

class PageDto {
  @IsOptional()
  @IsUUID()
  before?: string;
}

/** Every conversation route is for signed-in people only, including reads. */
export async function conversationSession(pdmux: PdmuxServices, request: Request): Promise<AuthSession> {
  const session = await sessionFor(pdmux, request);
  if (session.apiKey || apiKeyOfSession(session)) {
    throw new AppException("API_KEY_FORBIDDEN", "Conversations require a signed-in person", 403, { reason: "surface" });
  }
  return session;
}

export const conversationsPlugin: AppPlugin = (context) => {
  const pdmux = context.services.resolve(PDMUX);
  const service = pdmux.conversations;
  return new Elysia({ name: "pdmux.conversations" })
    .onBeforeHandle(() => pdmux.database.assertReady())
    .onBeforeHandle(refuseUnstorableInput)
    .get("/conversations", async ({ request }) => {
      const session = await conversationSession(pdmux, request);
      const shares = sharesFor(context, pdmux);
      const hosts = await shares.sharedHosts(session);
      const sessions = await shares.sharedSessions(session);
      return service.list(session, [...new Set([...hosts, ...sessions].map((entry) => entry.hostId))]);
    })
    .post("/conversations", async ({ request, body }) => {
      const session = await conversationSession(pdmux, request);
      const target = dto(ConnectDto, body);
      return { conversation: await service.connect(session, { ...target, hostId: target.hostId.toLowerCase() }) };
    })
    .get("/conversations/:id", async ({ request, params, query }) =>
      service.detail(await conversationSession(pdmux, request), params.id, dto(PageDto, query).before))
    .post("/conversations/:id/disconnect", async ({ request, params }) =>
      service.disconnect(await conversationSession(pdmux, request), params.id))
    .put("/conversations/retention", async ({ request, body }) => {
      const session = await conversationSession(pdmux, request);
      assertCanManageFleet(session);
      return service.setRetention(session, dto(RetentionDto, body).days);
    });
};
