import { startAsksNothing } from "@pdmux/core";
import { DISPATCH_TEXT_MAX, LAUNCH_VALUE_PATTERN, type MuxAsk } from "@pdmux/protocol";
import { IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength } from "class-validator";
import { Elysia } from "elysia";
import { LessThan, type Repository } from "typeorm";

import type { AuthSession } from "../auth/auth.service";
import { isUniqueViolation } from "../automation/automation-slots";
import { automationEnabled } from "../automation/automation-enabled";
import { viewFor, webCaller } from "../automation/automation.http";
import type { DispatchRequest } from "../automation/session-dispatch.entity";
import { isFinal, type DispatchTarget } from "../automation/session-dispatch.service";
import { AppException } from "../common/app-exception";
import { dto } from "../common/dto";
import { refuseUnstorableInput } from "../common/refuse-unstorable-input";
import type { AppPlugin } from "../core/services";
import { audit } from "../pdmux/pdmux.http";
import { PDMUX } from "../pdmux/pdmux.services";
import { runSessions } from "../workflows/run-sessions";
import { ConversationRequest } from "./conversation-request.entity";
import { conversationSession } from "./conversations.http";

class Once {
  @IsUUID()
  requestId!: string;
}

class Send extends Once {
  @IsString()
  @MaxLength(DISPATCH_TEXT_MAX)
  text!: string;
}

class Answer extends Once {
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  askId!: string;

  @IsOptional()
  @IsIn(["approve", "deny"])
  decision?: "approve" | "deny";

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(8)
  choice?: number;

  @IsOptional()
  @IsString()
  @MaxLength(DISPATCH_TEXT_MAX)
  text?: string;
}

class Start extends Once {
  @IsUUID()
  hostId!: string;

  @IsIn(["claude", "codex", "opencode"])
  provider!: string;

  @IsOptional()
  @Matches(/^[a-zA-Z0-9_-]{1,32}$/)
  name?: string;

  @IsOptional()
  @Matches(LAUNCH_VALUE_PATTERN)
  @MaxLength(128)
  model?: string;

  @IsOptional()
  @Matches(/^[^\p{Cc}]+$/u)
  @MaxLength(1024)
  cwd?: string;
}

function conflict(code: string): never {
  throw new AppException(code, "Check the current conversation in the terminal", 409);
}

/** Reserve before any side effect. An uncertain result must never cause a replay. */
export async function reserve(repo: Repository<ConversationRequest>, requestId: string, askKey?: string): Promise<void> {
  const now = Date.now();
  await repo.delete({ until: LessThan(now) });
  const until = now + 86_400_000;
  try {
    await repo.insert([{ key: requestId.toLowerCase(), until }, ...(askKey ? [{ key: askKey, until }] : [])]);
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    conflict("CONVERSATION_DUPLICATE");
  }
}

function prompt(text: string): string {
  if (!text.trim() || /^[!/]/.test(text.trimStart()) || /\p{Cc}/u.test(text.replaceAll("\n", "")) || Buffer.byteLength(text) > DISPATCH_TEXT_MAX) {
    throw new AppException("VALIDATION_FAILED", "Use a plain text prompt within the byte limit", 400);
  }
  return text;
}

type Current = { provider: string; state: string; ask?: MuxAsk | null };

export function sendRequest(current: Current, text: string): DispatchRequest {
  if (current.state !== "idle" || current.ask) conflict("CONVERSATION_BUSY");
  return { text: prompt(text), submit: true };
}

/** Use the label from the live question. The agent checks the occurrence and locates the row again. */
export function answerRequest({ provider, state, ask }: Current, input: Omit<Answer, "requestId">): DispatchRequest {
  if (state !== "waiting" || !ask?.id || ask.id !== input.askId) conflict("ASK_CHANGED");
  if (provider !== "claude" || ask.truncated || [input.choice, input.text, input.decision].filter((v) => v != null).length !== 1) {
    conflict("CONVERSATION_UNSUPPORTED");
  }
  const base: DispatchRequest = { askId: ask.id, submit: false, keys: [] };
  if (input.decision === "deny" && (ask.kind === "permission" || ask.kind === "plan")) return { ...base, keys: ["escape"] };
  if (ask.kind === "permission" && ask.text.trim() && input.decision === "approve") return { ...base, answer: { act: "allow" } };
  const question = ask.questions[0];
  if (ask.kind !== "question" || ask.questions.length !== 1 || !question || question.multi) conflict("CONVERSATION_UNSUPPORTED");
  if (input.text) return { ...base, text: prompt(input.text), answer: { act: "own" } };
  const label = question.options[(input.choice ?? 0) - 1]?.label;
  if (!label?.trim() || question.options.filter((option) => option.label === label).length !== 1) conflict("ASK_CHANGED");
  return { ...base, answer: { act: "choose", label } };
}

export const conversationActionsPlugin: AppPlugin = (context) => {
  const pdmux = context.services.resolve(PDMUX);
  const repo = pdmux.dataSource.getRepository(ConversationRequest);
  const dispatch = async (
    request: Request, set: { status?: number | string }, session: AuthSession,
    scope: { id?: string; organizationId: string; hostId: string; sessionCreatedAt?: number },
    target: DispatchTarget, action: "send" | "keys" | "start", payload: DispatchRequest,
  ) => {
    const { organizationId, hostId } = scope;
    const since = pdmux.agentRegistry.connectedSince(hostId);
    if (since === null || !pdmux.agentRegistry.conversationAbility(hostId)) conflict("CONVERSATION_OFFLINE");
    payload.conversationGuard = { since, ...(scope.id ? { id: scope.id } : {}) };
    const row = await audit(pdmux, request, session, `session.dispatch.${action}`,
      () => pdmux.sessionDispatch.submit({
        organizationId, hostId, target, action, request: payload, caller: webCaller(session), leaseId: null,
        ...(scope.sessionCreatedAt !== undefined ? { sessionCreatedAt: scope.sessionCreatedAt } : {}),
      }),
      (created) => ({ type: "host", id: hostId, metadata: { dispatchId: created.id, source: "conversation" } }));
    const settled = await pdmux.sessionDispatch.waitFor(organizationId, row.id, action === "start" ? 5_000 : 15_000);
    if (!isFinal(settled.status)) set.status = 202;
    return { dispatch: viewFor(session, settled) };
  };

  return new Elysia({ name: "pdmux.conversations.actions" })
    .onBeforeHandle(() => pdmux.database.assertReady())
    .onBeforeHandle(refuseUnstorableInput)
    .post("/conversations/:id/send", async ({ params, request, set, body }) => {
      const session = await conversationSession(pdmux, request);
      const input = dto(Send, body);
      const current = await pdmux.conversations.requireActive(session, params.id);
      const payload = sendRequest(current, input.text);
      payload.expectedProfile = current.provider;
      if (current.cliId) payload.expectedCliId = current.cliId;
      await reserve(repo, input.requestId);
      return dispatch(request, set, session, current, { backend: current.backend, sessionKey: current.sessionKey }, "send", payload);
    })
    .post("/conversations/:id/answer", async ({ params, request, set, body }) => {
      const session = await conversationSession(pdmux, request);
      const input = dto(Answer, body);
      const current = await pdmux.conversations.requireActive(session, params.id);
      const payload = answerRequest(current, input);
      payload.expectedProfile = current.provider;
      if (current.cliId) payload.expectedCliId = current.cliId;
      await reserve(repo, input.requestId, `${current.id}:${input.askId}`);
      return dispatch(request, set, session, current, { backend: current.backend, sessionKey: current.sessionKey }, "keys", payload);
    })
    .post("/conversations/start", async ({ request, set, body }) => {
      const session = await conversationSession(pdmux, request);
      const input = dto(Start, body);
      const { hostId, provider: program } = input;
      const { homeScope: organizationId } = await pdmux.access.session(session, hostId, "", "operate");
      if (!await automationEnabled()) conflict("AUTOMATION_DISABLED");
      const settings = await pdmux.fleetSettings.resolve(organizationId);
      if (settings.automationPaused) conflict("AUTOMATION_PAUSED");
      if (!settings.automatedInputDefault) conflict("SESSION_AUTOMATION_OFF");
      const host = await pdmux.hosts.getView(organizationId, hostId);
      if (!host.online) conflict("CONVERSATION_OFFLINE");
      if (!pdmux.agentRegistry.conversationAbility(hostId) || !host.terminal?.nativeSessions || !host.terminal.dispatch
        || !host.aiPrograms?.programs.some((cli) => cli.id === program)) conflict("CONVERSATION_UNSUPPORTED");
      const payload: DispatchRequest = { program, expectedProfile: program, permissionMode: "default", ...(input.model ? { model: input.model } : {}), ...(input.cwd ? { cwd: input.cwd } : {}) };
      if (startAsksNothing(payload, await pdmux.aiPrograms.catalog(organizationId))) conflict("CONVERSATION_UNSUPPORTED");
      await reserve(repo, input.requestId);
      const sessions = runSessions({
        terminals: pdmux.headlessTerminal, mux: pdmux.terminalMux, hosts: pdmux.hosts, waitMs: 2_000,
        ask: (id) => pdmux.agentRegistry.sendToHost(id, { type: "collect", what: "heartbeat" }),
      });
      const { sessionId: sessionKey } = await sessions.open({ scopeId: organizationId, userId: session.user.id, userName: webCaller(session).name },
        hostId, input.name ?? `${program}-${input.requestId.slice(0, 8)}`);
      const target = { backend: "native", sessionKey } as const;
      await sessions.report(hostId);
      const result = await dispatch(request, set, session, { organizationId, hostId }, target, "start", payload);
      return { target: { ...target, hostId }, ...result };
    });
};
