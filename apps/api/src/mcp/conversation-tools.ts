import type { ConversationAnswer, ConversationStart, ConversationTarget, DestroyPlan, PdmuxConversationGateway } from "@pdmux/mcp";

import type { AuthSession } from "../auth/auth.service";
import { webCaller } from "../automation/automation.http";
import { AppException } from "../common/app-exception";
import { cutText } from "../common/text-cut";
import { sender, type ConversationActions, type Typed, type Typing } from "../conversations/actions";
import { CONVERSATIONS_NEED_PERSON } from "../conversations/conversations.http";
import type { ConversationService } from "../conversations/conversations.service";
import { assertCanManageFleet } from "../fleet/session-scope";
import { permissionAudit, type HeldPermission, type KeyPermission, type PermissionRefusal } from "../key-permissions/key-permissions.service";
import { keySession, type KeySessionIdentity } from "./key-session";

/** What the conversation tools use: the service and the actions the REST routes call. */
export interface FleetConversationTools {
  service: ConversationService;
  actions: ConversationActions;
}

export interface ConversationToolDeps {
  tools: FleetConversationTools | null;
  /** The permission first, by the same check as REST. */
  permitted: (permission: KeyPermission, refusal: PermissionRefusal) => Promise<HeldPermission>;
  nameOf: (userId: string) => Promise<string | null>;
  audit: (entry: { tool: string; target?: { type: string; id?: string; label?: string }; metadata?: Record<string, unknown> }) => void;
}

interface Asking {
  tools: FleetConversationTools;
  used: HeldPermission;
  session: AuthSession;
}

/** The conversation routes as tools: the same permission, services and refusals (`conversations/`). */
export class ApiConversationTools implements PdmuxConversationGateway {
  constructor(
    private readonly identity: KeySessionIdentity,
    private readonly deps: ConversationToolDeps,
  ) {}

  private async asking(): Promise<Asking> {
    const used = await this.deps.permitted("conversations:use", CONVERSATIONS_NEED_PERSON);
    if (!this.deps.tools) throw new AppException("CONVERSATION_UNSUPPORTED", "Conversations are not available on this server", 404);
    return { tools: this.deps.tools, used, session: keySession(this.identity, await this.deps.nameOf(this.identity.userId)) };
  }

  private async noteRead({ tools, used }: Asking): Promise<void> {
    await tools.service.noteKeyRead(this.identity.userId, { id: this.identity.keyId, name: this.identity.keyName }, used);
  }

  private caller({ session }: Asking): Typing["caller"] {
    return sender({ ...webCaller(session), via: "mcp" }, this.identity.keyName);
  }

  private planned(tool: string, target: { type: string; id: string; label?: string }, used: HeldPermission, metadata: Record<string, unknown> = {}): void {
    this.deps.audit({ tool, target, metadata: { ...metadata, dryRun: true, confirmed: false, ...permissionAudit(used) } });
  }

  private done(tool: string, target: { type: string; id: string; label?: string }, used: HeldPermission, metadata: Record<string, unknown> = {}): void {
    this.deps.audit({ tool, target, metadata: { ...metadata, confirmed: true, ...permissionAudit(used) } });
  }

  async list(): Promise<unknown> {
    const asking = await this.asking();
    const listed = await asking.tools.service.list(asking.session);
    await this.noteRead(asking);
    return listed;
  }

  async get(conversationId: string, before?: string): Promise<unknown> {
    const asking = await this.asking();
    const detail = await asking.tools.service.detail(asking.session, conversationId, before);
    await this.noteRead(asking);
    return detail;
  }

  async connectPlan(target: ConversationTarget): Promise<DestroyPlan> {
    const { tools, used, session } = await this.asking();
    const { host, current, replaces } = await tools.service.judgeConnect(session, { ...target, hostId: target.hostId.toLowerCase() });
    this.planned("conversation_connect", { type: "host", id: host.id, label: host.label }, used);
    return {
      willDestroy: [{
        type: "conversation", id: host.id, label: `${current.name} on ${host.label}`,
        note: `from now both sides of what is said with ${target.provider} there are stored, what a person types at the terminal included; everybody who may operate the session can read it${replaces ? "; the chat kept of the session before is closed" : ""}`,
      }],
      reversible: true,
      retryWith: { ...target, confirm: true },
    };
  }

  async connect(target: ConversationTarget): Promise<unknown> {
    const { tools, used, session } = await this.asking();
    const conversation = await tools.service.connect(session, { ...target, hostId: target.hostId.toLowerCase() });
    this.done("conversation_connect", { type: "conversation", id: conversation.id }, used, { hostId: conversation.hostId });
    return { conversation };
  }

  async disconnectPlan(conversationId: string): Promise<DestroyPlan> {
    const { tools, used, session } = await this.asking();
    const { conversation } = await tools.service.detail(session, conversationId);
    this.planned("conversation_disconnect", { type: "conversation", id: conversation.id }, used);
    return {
      willDestroy: [{ type: "conversation", id: conversation.id, label: `${conversation.name} on ${conversation.hostLabel}`, note: "no further turns are stored; what is stored stays" }],
      reversible: false,
      retryWith: { conversationId, confirm: true },
    };
  }

  async disconnect(conversationId: string): Promise<unknown> {
    const { tools, used, session } = await this.asking();
    const done = await tools.service.disconnect(session, conversationId);
    this.done("conversation_disconnect", { type: "conversation", id: conversationId }, used);
    return done;
  }

  /** The message as the chat lists it. ⚠ ONE THAT HAS LEFT IS SAID TO HAVE LEFT: the service would only clear it from the list. */
  private async outgoing(asking: Asking, conversationId: string, outgoingId: string) {
    const { conversation, outgoing } = await asking.tools.service.detail(asking.session, conversationId);
    const message = outgoing.find((one) => one.id === outgoingId);
    if (message?.state === "delivered") {
      throw new AppException("OUTGOING_ALREADY_SENT", "This message has already left: the AI has it, so it cannot be withdrawn", 409);
    }
    return { conversation, message };
  }

  async withdrawPlan(conversationId: string, outgoingId: string): Promise<DestroyPlan> {
    const asking = await this.asking();
    const { conversation, message } = await this.outgoing(asking, conversationId, outgoingId);
    if (!message) throw new AppException("OUTGOING_NOT_FOUND", "This message is not listed as waiting any more: it may have left already", 404);
    if (!message.mine) throw new AppException("OUTGOING_NOT_YOURS", "Only the person who wrote a message can take it back", 403);
    this.planned("conversation_message_withdraw", { type: "conversation", id: conversation.id }, asking.used, { dispatchId: outgoingId });
    const { text, truncated } = cutText(message.text, 500);
    const what = message.state === "waiting"
      // A message being handed over is listed as waiting too.
      ? "the waiting message is taken back and never sent; if it is being handed to the AI at this moment it is too late (OUTGOING_SENDING) and the AI gets it"
      : `the notice of a message that ${message.state === "uncertain" ? "may or may not have arrived" : "was not delivered"} is cleared`;
    return {
      willDestroy: [{
        type: "conversation-message", id: message.id, label: `${conversation.name} on ${conversation.hostLabel}`,
        note: `${what} (its text: ${JSON.stringify(text)}${truncated ? ", cut" : ""})`,
      }],
      reversible: false,
      retryWith: { conversationId, outgoingId, confirm: true },
    };
  }

  async withdraw(conversationId: string, outgoingId: string): Promise<unknown> {
    const asking = await this.asking();
    const { message } = await this.outgoing(asking, conversationId, outgoingId);
    // `waiting` for what waits or is not listed, so that a message that left meanwhile is refused and not just cleared.
    const state = message?.state ?? "waiting";
    await asking.tools.service.removeOutgoing(asking.session, conversationId, outgoingId, state === "waiting" ? "waiting" : undefined);
    this.done("conversation_message_withdraw", { type: "conversation", id: conversationId }, asking.used, { dispatchId: outgoingId });
    if (state === "waiting") return { withdrawn: true };
    return { cleared: true, was: state, ...(state === "uncertain" ? { note: "It may have reached the AI: look at the terminal before you send it again." } : {}) };
  }

  async sendPlan(conversationId: string, text: string, requestId: string): Promise<DestroyPlan> {
    const asking = await this.asking();
    const { current, payload } = await asking.tools.actions.planSend(asking.session, conversationId, { text }, this.caller(asking));
    this.planned("conversation_send", { type: "host", id: current.hostId }, asking.used, { conversationId: current.id });
    return {
      willDestroy: [{
        type: "conversation", id: current.id, label: `${current.name} on ${current.hostLabel}`,
        note: `${current.provider} gets this text (${text.length} characters) as a prompt and acts on it, sent by ${this.caller(asking).name}${payload.inlet ? "; while it works or asks something the message waits here, up to an hour, and conversation_get shows it under outgoing" : ""}`,
      }],
      reversible: false,
      retryWith: { conversationId, text, requestId, confirm: true },
    };
  }

  async send(conversationId: string, text: string, requestId: string): Promise<unknown> {
    const asking = await this.asking();
    return this.typed("conversation_send", asking, (typing) => asking.tools.actions.send(typing, conversationId, { text, requestId }), { conversationId });
  }

  async answerPlan(conversationId: string, answer: ConversationAnswer, requestId: string): Promise<DestroyPlan> {
    const asking = await this.asking();
    const { current } = await asking.tools.actions.planAnswer(asking.session, conversationId, answer, this.caller(asking));
    this.planned("conversation_answer", { type: "host", id: current.hostId }, asking.used, { conversationId: current.id });
    const asked = cutText(current.ask?.text || current.ask?.questions[0]?.text || "", 500).text;
    const given = answer.decision ?? (answer.choice === undefined ? "your own text" : `choice ${answer.choice}: ${current.ask?.questions[0]?.options[answer.choice - 1]?.label ?? ""}`);
    return {
      willDestroy: [{
        type: "conversation", id: current.id, label: `${current.name} on ${current.hostLabel}`,
        note: `${current.provider}'s ${current.ask?.kind ?? "question"} (text from outside: ${JSON.stringify(asked)}) is answered with ${given}, by ${this.caller(asking).name}`,
      }],
      reversible: false,
      retryWith: { conversationId, ...answer, requestId, confirm: true },
    };
  }

  async answer(conversationId: string, answer: ConversationAnswer, requestId: string): Promise<unknown> {
    const asking = await this.asking();
    return this.typed("conversation_answer", asking, (typing) => asking.tools.actions.answer(typing, conversationId, { ...answer, requestId }), { conversationId });
  }

  async startPlan(input: ConversationStart, requestId: string): Promise<DestroyPlan> {
    const asking = await this.asking();
    const { hostId, hostLabel } = await asking.tools.actions.prepareStart(asking.session, { ...input, hostId: input.hostId.toLowerCase() });
    this.planned("conversation_start", { type: "host", id: hostId, label: hostLabel }, asking.used);
    return {
      willDestroy: [{
        type: "session", id: hostId, label: hostLabel,
        note: `a new session opens there and ${input.provider} starts in it${input.cwd ? ` in ${input.cwd}` : ""}, started by ${this.caller(asking).name}`,
      }],
      reversible: true,
      retryWith: { ...input, requestId, confirm: true },
    };
  }

  async start(input: ConversationStart, requestId: string): Promise<unknown> {
    const asking = await this.asking();
    return this.typed("conversation_start", asking, (typing) => asking.tools.actions.start(typing, { ...input, hostId: input.hostId.toLowerCase(), requestId }));
  }

  async retentionPlan(days: number): Promise<DestroyPlan> {
    const { tools, used, session } = await this.asking();
    assertCanManageFleet(session);
    const { retentionDays } = await tools.service.list(session);
    this.planned("conversation_retention_set", { type: "organization", id: this.identity.organizationId }, used, { days });
    return {
      willDestroy: [{
        type: "conversation-retention",
        note: `messages are kept ${days} days instead of ${retentionDays}, for everybody's chats in this scope${days < retentionDays ? "; older ones are deleted at once" : ""}`,
      }],
      reversible: days >= retentionDays,
      retryWith: { days, confirm: true },
    };
  }

  async setRetention(days: number): Promise<unknown> {
    const { tools, used, session } = await this.asking();
    const done = await tools.service.setRetention(session, days);
    this.done("conversation_retention_set", { type: "organization", id: this.identity.organizationId }, used, { days });
    return done;
  }

  private async typed<T extends Typed>(tool: string, asking: Asking, type: (typing: Typing) => Promise<T>, about: Record<string, unknown> = {}): Promise<Omit<T, "settled">> {
    const typing: Typing = {
      session: asking.session,
      caller: this.caller(asking),
      recorded: async (_action, hostId, submit) => {
        const row = await submit();
        this.done(tool, { type: "host", id: hostId }, asking.used, { ...about, dispatchId: row.id });
        return row;
      },
    };
    const { settled: _settled, ...result } = await type(typing);
    return result;
  }
}
