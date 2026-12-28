import { startAsksNothing } from "@pdmux/core";
import { DISPATCH_TEXT_MAX, LAUNCH_VALUE_PATTERN, type MuxAsk } from "@pdmux/protocol";
import { IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength } from "class-validator";
import { Elysia } from "elysia";
import { randomUUID } from "node:crypto";
import { In, LessThan, type EntityManager, type Repository } from "typeorm";

import type { AuthSession } from "../auth/auth.service";
import { isUniqueViolation } from "../automation/automation-slots";
import { automationEnabled } from "../automation/automation-enabled";
import { viewFor, webCaller } from "../automation/automation.http";
import type { DispatchRequest, SessionDispatch } from "../automation/session-dispatch.entity";
import { isFinal, QUEUE_TTL_MS, type DispatchCaller, type DispatchTarget, type DispatchView } from "../automation/session-dispatch.service";
import { AppException } from "../common/app-exception";
import { dto } from "../common/dto";
import { cutText } from "../common/text-cut";
import { refuseUnstorableInput } from "../common/refuse-unstorable-input";
import type { AppPlugin } from "../core/services";
import { audit } from "../pdmux/pdmux.http";
import { permissionAudit } from "../key-permissions/key-permissions.service";
import { PDMUX, type PdmuxServices } from "../pdmux/pdmux.services";
import { runSessions } from "../workflows/run-sessions";
import { ConversationRequest } from "./conversation-request.entity";
import { conversationCaller } from "./conversations.http";
import type { ConversationService } from "./conversations.service";
import type { Outgoing } from "./outgoing";
import { resolveScopeId } from "../fleet/session-scope";

export class Once {
  @IsUUID()
  requestId!: string;
}

export class Send extends Once {
  @IsString()
  @MaxLength(DISPATCH_TEXT_MAX)
  text!: string;
}

export class Answer extends Once {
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

export class Start extends Once {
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

/** Uses the number up, and with it the question it answers: a second insert of either is refused. */
async function useUp(repo: Repository<ConversationRequest>, requestId: string, askKey?: string): Promise<void> {
  const until = Date.now() + 86_400_000;
  await repo.insert([{ key: requestId.toLowerCase(), until }, ...(askKey ? [{ key: askKey, until }] : [])]);
}

function duplicate(error: unknown): never {
  if (!isUniqueViolation(error)) throw error;
  conflict("CONVERSATION_DUPLICATE");
}

const forgetOld = (repo: Repository<ConversationRequest>): Promise<unknown> => repo.delete({ until: LessThan(Date.now()) });

/** Reserve before any side effect. An uncertain result must never cause a replay. */
export async function reserve(repo: Repository<ConversationRequest>, requestId: string, askKey?: string): Promise<void> {
  await forgetOld(repo);
  await useUp(repo, requestId, askKey).catch(duplicate);
}

function prompt(text: string): string {
  if (!text.trim() || /^[!/]/.test(text.trimStart()) || /\p{Cc}/u.test(text.replaceAll("\n", "")) || Buffer.byteLength(text) > DISPATCH_TEXT_MAX) {
    throw new AppException("VALIDATION_FAILED", "Use a plain text prompt within the byte limit", 400);
  }
  return text;
}

/** Whether a request ended before the agent was handed it, so that nothing of it was typed. */
function neverSent(row: Pick<SessionDispatch, "status" | "sentAt">): boolean {
  return (row.status === "refused" || row.status === "expired") && !row.sentAt;
}

type Current = { provider: string; state: string; ask?: MuxAsk | null };

/**
 * The server holds a message until the CLI is free, whatever it is doing now. One for a CLI without a way in of its own is
 * marked to be typed, so that it does not wait for a way in that never was. Refused only where nothing says what the CLI does.
 */
export function sendRequest({ takesPrompts, wayIn }: { takesPrompts: boolean; wayIn: boolean }, text: string): DispatchRequest {
  if (!takesPrompts) conflict("CONVERSATION_BUSY");
  return { text: prompt(text), submit: true, inlet: true, ...(wayIn ? {} : { typed: true }) };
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

/** Who types: the person, and for a key of theirs its name beside them. */
export function sender(caller: DispatchCaller, keyName: string | null | undefined): DispatchCaller {
  return keyName === undefined ? caller : { ...caller, name: cutText(`${caller.name} (API key ${keyName ?? "without a name"})`, 255).text };
}

/** Who asks for something to be typed, and how that door records it. */
export interface Typing {
  session: AuthSession;
  caller: DispatchCaller;
  /** Submits and writes the audit row of the dispatch. */
  recorded(action: "send" | "keys" | "start", hostId: string, submit: () => Promise<SessionDispatch>): Promise<SessionDispatch>;
}

export interface Typed {
  dispatch: DispatchView;
  /** Whether the host has said how it ended; false answers 202. */
  settled: boolean;
  /** A message the server holds until the AI takes it, as the chat shows it. */
  outgoing?: Outgoing;
}

type ActionServices =
  | "access" | "agentRegistry" | "aiPrograms" | "conversationOutgoing" | "conversations" | "dataSource" | "fleetSettings" | "headlessTerminal" | "hosts" | "sessionDispatch" | "terminalMux";
type Scope = { id?: string; organizationId: string; hostId: string; sessionCreatedAt?: number };
/** What is written in the transaction that stores the dispatch. */
type Along = (manager: EntityManager) => Promise<void>;
type Active = Awaited<ReturnType<ConversationService["requireActive"]>>;

/**
 * What the conversation routes and the MCP tools both do when something is typed. Each `plan` and `prepare` judges and
 * changes nothing, which is what a tool asked without `confirm` answers from.
 */
export function conversationActions(pdmux: Pick<PdmuxServices, ActionServices>, automationOn: () => Promise<boolean> = automationEnabled) {
  const repo = () => pdmux.dataSource.getRepository(ConversationRequest);
  const connected = (hostId: string): number => {
    const since = pdmux.agentRegistry.connectedSince(hostId);
    if (since === null || !pdmux.agentRegistry.conversationAbility(hostId)) conflict("CONVERSATION_OFFLINE");
    return since;
  };

  const request = (scope: Scope, target: DispatchTarget, action: "send" | "keys" | "start", payload: DispatchRequest, caller: DispatchCaller) => ({
    organizationId: scope.organizationId, hostId: scope.hostId, target, action, request: payload, caller, leaseId: null,
    ...(scope.sessionCreatedAt !== undefined ? { sessionCreatedAt: scope.sessionCreatedAt } : {}),
  });

  /** `unsent` runs when it is certain that the agent was never handed the request. */
  const dispatch = async (typing: Typing, scope: Scope, target: DispatchTarget, action: "keys" | "start", payload: DispatchRequest, unsent?: () => Promise<unknown>): Promise<Typed> => {
    const { organizationId, hostId } = scope;
    const id = randomUUID();
    let row: SessionDispatch;
    try {
      payload.conversationGuard = { since: connected(hostId), ...(scope.id ? { id: scope.id } : {}) };
      row = await typing.recorded(action, hostId, () => pdmux.sessionDispatch.submit({ ...request(scope, target, action, payload, typing.caller), id }));
    } catch (error) {
      // With no row nothing was handed on. With one, whatever failed after it, it may still go out.
      if (unsent && !await pdmux.sessionDispatch.find(id)) await unsent();
      throw error;
    }
    const settled = await pdmux.sessionDispatch.waitFor(organizationId, row.id, action === "start" ? 5_000 : 15_000);
    if (unsent && neverSent(settled)) await unsent();
    // Still queued behind another request: it can be refused when its turn comes.
    else if (unsent && !isFinal(settled.status)) {
      void pdmux.sessionDispatch.waitFor(organizationId, row.id, QUEUE_TTL_MS)
        .then((late) => neverSent(late) ? unsent() : undefined)
        .catch(() => undefined);
    }
    return { dispatch: viewFor(typing.session, settled), settled: isFinal(settled.status) };
  };

  const guarded = (payload: DispatchRequest, current: Active): DispatchRequest => {
    payload.expectedProfile = current.provider;
    if (current.cliId) payload.expectedCliId = current.cliId;
    return payload;
  };

  const prepareSend = async (session: AuthSession, id: string, input: Pick<Send, "text">) => {
    const active = await pdmux.conversations.requireActive(session, id);
    // Behind messages that still wait, a later one waits too, also where nothing says for the moment what the AI does.
    const current = active.takesPrompts ? active : { ...active, takesPrompts: await pdmux.conversationOutgoing.waits(active) };
    const wayIn = current.wayIn && pdmux.conversationOutgoing.waitsForWay(active);
    return { current, payload: guarded(sendRequest({ ...current, wayIn }, input.text), current) };
  };

  const prepareAnswer = async (session: AuthSession, id: string, input: Omit<Answer, "requestId">) => {
    const current = await pdmux.conversations.requireActive(session, id);
    return { current, payload: guarded(answerRequest(current, input), current) };
  };

  /** Stores the message and answers at once: it waits its turn, and the chat says what became of it. */
  const hold = async (typing: Typing, current: Active, payload: DispatchRequest, requestId: string, along: Along): Promise<Typed> => {
    connected(current.hostId);
    const { session, caller } = typing;
    payload.conversationGuard = { id: current.id };
    payload.requestId = requestId;
    payload.as = { scope: resolveScopeId(session), ...(session.apiKey ? { keyId: session.apiKey.keyId } : {}) };
    const target = { backend: current.backend, sessionKey: current.sessionKey };
    const { id } = await typing.recorded("send", current.hostId, () => pdmux.sessionDispatch.submit(request(current, target, "send", payload, caller), along));
    await pdmux.conversationOutgoing.trim(current, session.user.id);
    // Read again: the audited copy is what goes over the wire, without its dates.
    const row = await pdmux.sessionDispatch.get(current.organizationId, id);
    return { dispatch: viewFor(session, row), settled: false, outgoing: { ...pdmux.conversationOutgoing.view(session, row), text: payload.text ?? "" } };
  };

  /** What typing into the chat's session would be refused for, asked of the same gate; nothing is written. */
  const judge = async <T extends { current: Active; payload: DispatchRequest }>(prepared: T, action: "send" | "keys", caller: DispatchCaller): Promise<T> => {
    const { current, payload } = prepared;
    connected(current.hostId);
    await pdmux.sessionDispatch.judge(request(current, { backend: current.backend, sessionKey: current.sessionKey }, action, payload, caller));
    return prepared;
  };

  const prepareStart = async (session: AuthSession, input: Omit<Start, "requestId">) => {
    const { hostId, provider: program } = input;
    const { homeScope: organizationId } = await pdmux.access.session(session, hostId, "", "operate");
    if (!await automationOn()) conflict("AUTOMATION_DISABLED");
    const settings = await pdmux.fleetSettings.resolve(organizationId);
    if (settings.automationPaused) conflict("AUTOMATION_PAUSED");
    if (!settings.automatedInputDefault) conflict("SESSION_AUTOMATION_OFF");
    const host = await pdmux.hosts.getView(organizationId, hostId);
    if (!host.online) conflict("CONVERSATION_OFFLINE");
    if (!pdmux.agentRegistry.conversationAbility(hostId) || !host.terminal?.nativeSessions || !host.terminal.dispatch
      || !host.aiPrograms?.programs.some((cli) => cli.id === program)) conflict("CONVERSATION_UNSUPPORTED");
    const payload: DispatchRequest = { program, expectedProfile: program, permissionMode: "default", ...(input.model ? { model: input.model } : {}), ...(input.cwd ? { cwd: input.cwd } : {}) };
    if (startAsksNothing(payload, await pdmux.aiPrograms.catalog(organizationId))) conflict("CONVERSATION_UNSUPPORTED");
    return { organizationId, hostId, hostLabel: host.label, payload };
  };

  return {
    planSend: async (session: AuthSession, id: string, input: Pick<Send, "text">, caller: DispatchCaller) =>
      judge(await prepareSend(session, id, input), "send", caller),
    planAnswer: async (session: AuthSession, id: string, input: Omit<Answer, "requestId">, caller: DispatchCaller) =>
      judge(await prepareAnswer(session, id, input), "keys", caller),
    prepareStart,
    /**
     * ⚠ THE NUMBER AND THE MESSAGE ARE STORED IN ONE TRANSACTION, so a client whose answer was lost sends the same number again
     * and learns the truth: `CONVERSATION_DUPLICATE` where the message is stored, whatever else a second one would be refused
     * for by now, and a send like any other where it is not. A refusal uses no number up.
     */
    async send(typing: Typing, id: string, input: Pick<Send, "text" | "requestId">): Promise<Typed> {
      const { requestId } = input;
      const refuseUsed = async (): Promise<void> => {
        if (await repo().existsBy({ key: requestId.toLowerCase() })) conflict("CONVERSATION_DUPLICATE");
      };
      await forgetOld(repo());
      try {
        const { current, payload } = await prepareSend(typing.session, id, input);
        const along: Along = (manager) => useUp(manager.getRepository(ConversationRequest), requestId);
        await pdmux.conversationOutgoing.assertRoom(current);
        return await hold(typing, current, payload, requestId, along);
      } catch (error) {
        // The first one is stored: it can be the very reason why this one is refused.
        if (isUniqueViolation(error) || error instanceof AppException) await refuseUsed();
        throw error;
      }
    },
    async answer(typing: Typing, id: string, input: Answer): Promise<Typed> {
      const { current, payload } = await prepareAnswer(typing.session, id, input);
      const askKey = `${current.id}:${input.askId}`;
      await reserve(repo(), input.requestId, askKey);
      // ⚠ GIVEN BACK ONLY WHEN NOTHING CAN HAVE BEEN TYPED: an answer that went, or may have gone, never goes again.
      const giveBack = () => repo().delete({ key: In([input.requestId.toLowerCase(), askKey]) });
      return dispatch(typing, current, { backend: current.backend, sessionKey: current.sessionKey }, "keys", payload, giveBack);
    },
    async start(typing: Typing, input: Start): Promise<Typed & { target: { backend: "native"; sessionKey: string; hostId: string } }> {
      const { organizationId, hostId, payload } = await prepareStart(typing.session, input);
      await reserve(repo(), input.requestId);
      const sessions = runSessions({
        terminals: pdmux.headlessTerminal, mux: pdmux.terminalMux, hosts: pdmux.hosts, waitMs: 2_000,
        ask: (id) => pdmux.agentRegistry.sendToHost(id, { type: "collect", what: "heartbeat" }),
      });
      const { sessionId: sessionKey } = await sessions.open({ scopeId: organizationId, userId: typing.session.user.id, userName: typing.caller.name },
        hostId, input.name ?? `${input.provider}-${input.requestId.slice(0, 8)}`);
      const target = { backend: "native", sessionKey } as const;
      await sessions.report(hostId);
      const result = await dispatch(typing, { organizationId, hostId }, target, "start", payload);
      return { target: { ...target, hostId }, ...result };
    },
  };
}
export type ConversationActions = ReturnType<typeof conversationActions>;

export const conversationActionsPlugin: AppPlugin = (context) => {
  const pdmux = context.services.resolve(PDMUX);
  const actions = conversationActions(pdmux);
  pdmux.mcp.setConversationTools({ service: pdmux.conversations, actions });
  const typing = async (request: Request): Promise<Typing> => {
    const { session, used } = await conversationCaller(pdmux, request);
    return {
      session,
      caller: sender(webCaller(session), session.apiKey?.name),
      recorded: (action, hostId, submit) => audit(pdmux, request, session, `session.dispatch.${action}`, submit,
        (created) => ({ type: "host", id: hostId, metadata: { dispatchId: created.id, source: "conversation", ...(used ? permissionAudit(used) : {}) } })),
    };
  };
  const answered = <T extends Typed>({ settled, ...result }: T, set: { status?: number | string }) => {
    if (!settled) set.status = 202;
    return result;
  };

  return new Elysia({ name: "pdmux.conversations.actions" })
    .onBeforeHandle(() => pdmux.database.assertReady())
    .onBeforeHandle(refuseUnstorableInput)
    .post("/conversations/:id/send", async ({ params, request, set, body }) => {
      const who = await typing(request);
      return answered(await actions.send(who, params.id, dto(Send, body)), set);
    })
    .post("/conversations/:id/answer", async ({ params, request, set, body }) => {
      const who = await typing(request);
      return answered(await actions.answer(who, params.id, dto(Answer, body)), set);
    })
    .post("/conversations/start", async ({ request, set, body }) => {
      const who = await typing(request);
      return answered(await actions.start(who, dto(Start, body)), set);
    });
};
