import type { RateLimitRoute } from "@podosoft/podokit-runtime";
import { MCP_PICTURE_MAX_BYTES, type PdmuxRecordGateway, type PdmuxTier, type SessionPictureInput, type StepConversationQuestion } from "@pdmux/mcp";

import type { AuthSession } from "../auth/auth.service";
import { AppException } from "../common/app-exception";
import { cutText } from "../common/text-cut";
import { stageValues } from "../issue-trackers/stage-values";
import { PICTURE_REQUEST_SECONDS, type SessionPictureService } from "../terminal/session-picture.service";
import { SESSION_PICTURE_BUDGET } from "../terminal/session-picture";
import { WORKFLOW_CONVERSATION_BUDGET } from "../workflows/workflow.contract";
import { conversationQuery, type StepConversations } from "../workflows/step-conversation";
import type { FleetAdminTools, FleetWorkflowTools } from "./fleet-gateway";
import { keySession, type KeySessionIdentity } from "./key-session";

/** The most items of one list and characters of one text an answer of `bounded` keeps. */
const ITEMS_MAX = 500;
const TEXT_MAX = 200;
/** As many moves as the route reads. */
const MOVES_MAX = 50;

export interface StepConversationTools {
  reader: Pick<StepConversations, "read">;
  /** The scope whose files of that host this session may read, as the files route decides it. */
  hostScope: (session: AuthSession, hostId: string) => Promise<string>;
}

export interface FleetPictureTools {
  service: Pick<SessionPictureService, "take">;
  /** The scope this session may type into that session in, as the picture route decides it. */
  scopeFor: (session: AuthSession, hostId: string, sessionKey: string) => Promise<string>;
}

/** Counts a tool's call as the REST route it stands for counts one; `params` fill the route's `:name` segments. */
export type ToolBudget = (route: RateLimitRoute, params: Record<string, string>) => Promise<void>;

export interface RecordToolDeps {
  tier: PdmuxTier;
  workflows: () => FleetWorkflowTools;
  admin: () => FleetAdminTools;
  pictures: FleetPictureTools | null;
  typable: (scope: string, hostId: string, target: { backend: "native" | "tmux"; sessionKey: string }) => Promise<void>;
  budget: ToolBudget | undefined;
  /** Refuses a session the host does not report, as the other session tools do. */
  listed: (scope: string, hostId: string, target: { backend: "native" | "tmux"; sessionKey: string }) => Promise<unknown>;
  audit: (entry: { tool: string; target?: { type: string; id?: string; label?: string }; metadata?: Record<string, unknown> }) => void;
}

/** `value` with long texts and lists cut, and `cut: true` on the top when anything was. */
export function bounded(value: object): Record<string, unknown> {
  let cut = false;
  const walk = (one: unknown): unknown => {
    if (typeof one === "string") {
      const short = cutText(one, TEXT_MAX);
      cut ||= short.truncated;
      return short.text;
    }
    if (Array.isArray(one)) {
      cut ||= one.length > ITEMS_MAX;
      return one.slice(0, ITEMS_MAX).map(walk);
    }
    if (typeof one !== "object" || one === null) return one;
    return Object.fromEntries(Object.entries(one).map(([key, item]) => [key, walk(item)]));
  };
  const short = walk(value) as Record<string, unknown>;
  return cut ? { ...short, cut: true } : short;
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function pictureBytes(data: string): Buffer {
  // Judged by the length of the text first: what is too large is never decoded.
  if (data.length > Math.ceil(MCP_PICTURE_MAX_BYTES / 3) * 4) {
    throw new AppException("PICTURE_TOO_LARGE", `A picture put through a tool is at most ${MCP_PICTURE_MAX_BYTES} bytes`, 413, { maxBytes: MCP_PICTURE_MAX_BYTES });
  }
  if (data.length % 4 !== 0 || !BASE64.test(data)) throw new AppException("VALIDATION_ERROR", "data is the picture as base64, without a data: prefix", 400);
  return Buffer.from(data, "base64");
}

/** The read routes of workflows, AIs and trackers, and the picture route, as tools: the same services and refusals. */
export class ApiRecordTools implements PdmuxRecordGateway {
  constructor(
    private readonly identity: KeySessionIdentity,
    private readonly deps: RecordToolDeps,
  ) {}

  private get scope(): string {
    return this.identity.organizationId;
  }

  private assertOperate(what: string): void {
    if (this.deps.tier === "read") throw new AppException("MCP_TIER_INSUFFICIENT", `This token cannot ${what}`, 403);
  }

  async issueMoves(workflowId: string, subject: string): Promise<unknown> {
    const { moves } = await this.deps.workflows().service.issueMoves(this.scope, workflowId, subject, this.deps.tier === "read");
    return moves.length >= MOVES_MAX ? { moves, cut: true } : { moves };
  }

  async aiUses(key: string): Promise<unknown> {
    const { ais } = this.deps.workflows();
    if (!ais) throw new AppException("WORKFLOWS_UNAVAILABLE", "This server does not manage the AIs of workflows", 503);
    return bounded(await ais.uses(this.scope, key));
  }

  async stepConversation(runId: string, stepId: string, question: StepConversationQuestion): Promise<unknown> {
    this.assertOperate("read a step's conversation");
    const { service, conversations } = this.deps.workflows();
    if (!conversations) throw new AppException("WORKFLOWS_UNAVAILABLE", "This server reads no conversations of steps", 503);
    await this.deps.budget?.(WORKFLOW_CONVERSATION_BUDGET, { runId, stepId });
    // The route's own check of what is asked for, which takes text as a query does.
    const { attempt, since, before } = conversationQuery(Object.fromEntries(
      Object.entries(question).flatMap(([name, value]) => (value === undefined ? [] : [[name, String(value)]])),
    ));
    const step = await service.stepOfRun(this.scope, runId, stepId);
    if (step.hostId === null) throw new AppException("CONVERSATION_NONE", "This step does not say where a conversation is kept", 404);
    const homeScope = await conversations.hostScope(keySession(this.identity, null), step.hostId);
    const conversation = await conversations.reader.read(
      { reader: this.identity.userId, step, attempt, host: { scope: homeScope, id: step.hostId }, since, before },
      async () => this.deps.audit({ tool: "workflow_step_conversation", target: { type: "workflow-run", id: runId }, metadata: { stepId: step.id, ...(before === null ? {} : { before }) } }),
    );
    return { conversation };
  }

  async stageValues(name: string, query: { project?: string; owner?: string; number?: string }): Promise<unknown> {
    this.assertOperate("ask a tracker for its stages");
    const { connections, assertMayReadFleetSetup } = this.deps.admin();
    await assertMayReadFleetSetup(this.identity.userId, this.scope);
    const found = (await connections.list(this.scope)).find((row) => row.name === name);
    if (!found) throw new AppException("CONNECTION_NOT_FOUND", "No HTTP connection of that name", 404);
    try {
      return bounded(await stageValues(await connections.resolveById(this.scope, found.id), query));
    } catch (error) {
      if (error instanceof AppException) throw error;
      // ⚠ NOTHING OF IT IS PASSED ON: it was raised while the headers were being sent.
      throw new AppException("ISSUE_STAGES_FAILED", "Could not list issue stages for this connection", 502);
    }
  }

  async putPicture({ hostId, backend, sessionId, tmuxId, data }: SessionPictureInput): Promise<unknown> {
    const { pictures } = this.deps;
    if (!pictures) throw new AppException("PICTURE_UNAVAILABLE", "This server does not put pictures into sessions", 503);
    // Counted first, refused ones included, as the route counts them.
    await this.deps.budget?.(SESSION_PICTURE_BUDGET, { hostId });
    this.assertOperate("put a picture into a session");
    // ⚠ BEFORE ANY USE: a session's switch is found by the exact id, so another spelling would miss it.
    const id = sessionId?.toLowerCase();
    const sessionKey = backend === "native" ? id : tmuxId;
    if (!sessionKey) throw new AppException("VALIDATION_FAILED", backend === "native" ? "A native session is named by sessionId" : "A tmux session is named by tmuxId, such as $3", 400);
    const body = pictureBytes(data);
    const scope = await pictures.scopeFor(keySession(this.identity, null), hostId, backend === "native" ? sessionKey : "");
    await this.deps.typable(scope, hostId, { backend, sessionKey });
    await this.deps.listed(scope, hostId, { backend, sessionKey });
    // The service reads a request's body; this one is given up with the time the route gives its own.
    const request = new Request("http://mcp.invalid/picture", { method: "POST", body: new Uint8Array(body), signal: AbortSignal.timeout(PICTURE_REQUEST_SECONDS * 1000) });
    const { path, width, height, bytes, type } = await pictures.service.take(scope, hostId, request);
    this.deps.audit({ tool: "session_picture_put", target: { type: "host", id: hostId }, metadata: { backend, sessionId: id, tmuxId, type, bytes: bytes.byteLength } });
    return { path, width, height, bytes: bytes.byteLength };
  }
}
