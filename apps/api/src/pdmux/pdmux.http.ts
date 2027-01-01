import { changesIcon } from "../hosts/host-icon";
import type { ListSharing } from "@pdmux/protocol/shares";
import { DESKTOP } from "../desktop/desktop.module";
import { sameShown } from "../desktop/desktop-router";
import { isDesktopRuntime } from "../desktop/local-auth";
import type { AccessDecision } from "../fleet/access";
import { ROUTE_LEVELS } from "../fleet/access-levels";
import { permissionAudit, type HeldPermission } from "../key-permissions/key-permissions.service";
import { assertMayManageAiClis, assertMayManageCredentials, assertNoValueFromKey, type CredentialGranter, assertMayManageSignIns, granterOf, type SignInCaller } from "../fleet/credential-grant";
import { MEMBERSHIPS } from "../auth/memberships";
import { peopleHttpPlugin } from "../people/people.http";
import type { MemberCheck } from "../fleet/member-scope";
import { keyTeamsHttpPlugin } from "../people/key-teams.http";
import { actorOf as shareActorOf, sharesFor, sharesHttpPlugin } from "../shares/shares.http";
import { refuseUnstorableInput } from "../common/refuse-unstorable-input";
import { approvalReaderOf } from "../workflows/approval-access";
import { type HostCredentialView, inlineSafe, mimeOf } from "@pdmux/core";
import { FS_CAPS, FS_CHUNK_BYTES, FS_RESOLVE_CAPS } from "@pdmux/protocol";
import { AppException } from "@podosoft/podokit-contracts";
import { requireFileAccess } from "../auth/key-surface";
import { Elysia, t } from "elysia";
import { controlBody, createTransferBody, decisionBody, manifestBody, transferChunkBody } from "../file-transfers/http-schema";
import type { TransferOwner } from "../file-transfers/file-transfers.service";
import { collectNow, isCollectTarget } from "../agents/collect-now";
import { CreateAgentEnrollmentDto } from "../agents/dto/create-agent-enrollment.dto";
import { CreateAgentTokenDto } from "../agents/dto/create-agent-token.dto";
import { EnrollAgentDto } from "../agents/dto/enroll-agent.dto";
import { FleetUpdateAgentDto, UpdateAgentDto } from "../agents/dto/update-agent.dto";
import type { AuthSession } from "../auth/auth.service";
import { dto } from "../common/dto";
import { clientAddressOf } from "../core/client-address";
import type { AppPlugin } from "../core/services";
import { UpdateFleetSettingsDto } from "../fleet/dto/update-fleet-settings.dto";
import {
  assertCanManageFleet,
  assertCanOperateFleet,
  assertMayReadFleetSetup,
  canManageFleet,
  isPersonalScope,
  mcpCeilingFor,
  resolveScopeId,
} from "../fleet/session-scope";
import { CreateHostDto } from "../hosts/dto/create-host.dto";
import { hostPathsFor, hostViewForBrowser, type HostPathsShown } from "../hosts/host-view";
import {
  CreateHostGitRootDto,
  UpdateHostGitRootDto,
} from "../hosts/dto/host-git-root.dto";
import {
  CreateHostServiceDto,
  ReorderHostServicesDto,
  UpdateHostServiceDto,
} from "../hosts/dto/host-service.dto";
import { MoveHostDto } from "../hosts/dto/move-host.dto";
import { ReorderHostsDto } from "../hosts/dto/reorder-hosts.dto";
import { SetEnabledDto } from "../hosts/dto/set-enabled.dto";
import { UpdateHostDto } from "../hosts/dto/update-host.dto";
import { CreateMcpKeyDto } from "../mcp/dto/create-mcp-key.dto";
import { CreateMcpTokenDto } from "../mcp/dto/create-mcp-token.dto";
import { MCP_TIERS } from "../mcp/mcp-tier";
import { MCP_TOKEN_EXPIRY_DAYS } from "../mcp/user-mcp-key.crypto";
import { CreateLayoutDto, PutHostPrefDto, PutLayoutDto, UpdateLayoutDto } from "../prefs/dto/prefs.dto";
import {
  CreateServiceExposureDto,
  DiscoverCloudflareDto,
  PutCloudflareIntegrationDto,
  UpdateServiceExposureDto,
} from "../integrations/dto/cloudflare.dto";
import { MuxCopyModeDto, MuxHistoryDto, MuxRenameDto, MuxSessionDto } from "../terminal/dto/terminal-mux.dto";
import { PICTURE_REQUEST_SECONDS } from "../terminal/session-picture.service";
import { PDMUX, type PdmuxServices } from "./pdmux.services";
import { ApplyAiCliInstallDto, PreviewAiCliInstallDto, SetAiCliInstallDto } from "../ai-cli-installs/dto/ai-cli-install.dto";
import { AiProgramDto } from "../ai-programs/dto/ai-program.dto";
import type { DeviceSignIns } from "../host-credentials/device-sign-ins";
import { ApplyHostCredentialDto, CreateHostCredentialDto, PreviewHostCredentialDto, StartSignInDto, UpdateHostCredentialDto } from "../host-credentials/dto/host-credential.dto";
import { HttpConnectionDto } from "../http-connections/dto/http-connection.dto";
import { mayUseInternal } from "../http-connections/http-connections.service";
import { stageValues } from "../issue-trackers/stage-values";
import { fleetEventResponse, fleetTeamReach, sharedHostCandidates } from "./fleet-events";
import { chatReach } from "../chat/chat-reach";

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function stringValue(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function userId(session: AuthSession): string {
  if (typeof session.user.id !== "string" || session.user.id.length === 0) {
    throw new AppException("AUTH_REQUIRED", "No user is attached to the session", 401);
  }
  return session.user.id;
}

/**
 * The id of the screen that saved a layout (`x-pdmux-writer`), carried on the change notice
 * so that screen can ignore its own echo. Anything else is dropped: it only ever names a tab.
 */
export const LAYOUT_WRITER_HEADER = "x-pdmux-writer";
function layoutWriter(request: Request): string | null {
  const value = request.headers.get(LAYOUT_WRITER_HEADER);
  return value && /^[\w-]{1,64}$/.test(value) ? value : null;
}

/**
 * The layout set a screen's edit was made on, as `GET /prefs` named it (`layoutSet`). A desktop
 * app has two sets, before and after server sign-in; a server has one and names none.
 */
export const LAYOUT_SET_HEADER = "x-pdmux-layout-set";
/** Beside it on `GET /hosts`: which server, account and workspace a signed-in desktop app's list belongs to. */
export const CONNECTION_HEADER = "x-pdmux-connection";
function layoutMadeOn(request: Request): string | null {
  return request.headers.get(LAYOUT_SET_HEADER);
}

/** A transfer is filed under the host's own scope, also when a team share opens the host to the caller. */
function transferOwner(session: AuthSession, hostId: string, homeScope: string): TransferOwner {
  return { userId: userId(session), organizationId: homeScope, hostId };
}

/**
 * A host route's decision from the level table (`fleet/access-levels.ts`): the caller's own scope as
 * before, or the owner's when a team share opens the host at the route's level.
 *
 * `ownGuard` is the route's check for the caller's own scope (an organization member who is not an
 * admin, a key's tier), judged in the scope the host lives in:
 * - the active scope: the guard as it is;
 * - the caller's personal scope while an organization is active (team sharing on, a person, not a key):
 *   the guard under the personal scope's rules, as if no organization were active. The host is theirs, and
 *   the organization's administrators decide nothing about it;
 * - through a share: the share's level instead, so a refused guard still lets a share through.
 * Otherwise it answers as it did before: the guard's refusal first. With the switch off nothing above
 * the first case can hold. `need` only ever raises the table's level (a forced power-off stays home).
 */
export async function hostAccess(
  services: PdmuxServices,
  session: AuthSession,
  hostId: string,
  route: string,
  options: { ownGuard?: (session: AuthSession) => void; need?: "home" } = {},
): Promise<AccessDecision> {
  const entry = ROUTE_LEVELS[route];
  if (!entry) throw new Error(`No access level for ${route}`);
  const need = options.need ?? entry.need;
  if (options.ownGuard) {
    try {
      options.ownGuard(session);
    } catch (refused) {
      const decided = await services.access.host(session, hostId, need).catch(() => null);
      if (decided?.via === "team") return decided;
      if (decided && ownPersonalBesides(session, decided)) {
        options.ownGuard(asPersonal(session));
        return decided;
      }
      throw refused;
    }
  }
  return services.access.host(session, hostId, need);
}

/**
 * Whether the decision opens the caller's own personal scope while it is not the scope they act in (an
 * organization is active). `AccessService.ownScope` grants that only to a person with team sharing on.
 */
export function ownPersonalBesides(session: AuthSession, decided: AccessDecision): boolean {
  return decided.via === "own" && decided.homeScope === `personal:${userId(session)}` && decided.homeScope !== resolveScopeId(session);
}

/** The session as it reads with no organization active: what the guards call the personal scope. */
export function asPersonal(session: AuthSession): AuthSession {
  return { ...session, session: { ...session.session, activeOrganizationId: null } } as AuthSession;
}

/**
 * The host paths a view of a host shared to the caller shows: at `view`, none (no AI CLI's transcript, no
 * agent file); from `operate` up, what the caller's own hosts show them.
 */
function sharedPaths(level: string, own: Required<HostPathsShown>): Required<HostPathsShown> {
  return level === "view" ? { hostPaths: false, hookBinary: false } : own;
}

/**
 * The scope whose host credentials this request manages, on a server: a signed-in fleet administrator's, or that of a key
 * of theirs with `hosts:credentials`, which `used` then names for the audit row.
 */
async function credentialScope(services: PdmuxServices, request: Request): Promise<{ session: AuthSession; scope: string; used: Record<string, unknown>; granter: CredentialGranter }> {
  // A desktop app keeps no organization's secrets, and removing it would leave no way to withdraw them.
  if (isDesktopRuntime()) throw new AppException("CREDENTIALS_UNAVAILABLE", "The desktop app has no host credentials", 404);
  const session = await sessionFor(services, request);
  const used = usedAudit(await assertMayManageCredentials(session, services.keyPermissions));
  return { session, scope: resolveScopeId(session), used, granter: granterOf(session, services.keyPermissions) };
}

/** The sign-ins of hosts and who asks for them: the person who manages credentials, or a key of theirs that may. */
async function signInScope(services: PdmuxServices, request: Request): Promise<{ session: AuthSession; signIns: DeviceSignIns; by: SignInCaller }> {
  if (!services.deviceSignIns) throw new AppException("CREDENTIALS_UNAVAILABLE", "The desktop app has no host credentials", 404);
  const session = await sessionFor(services, request);
  return { session, signIns: services.deviceSignIns, by: await assertMayManageSignIns(session, services.keyPermissions) };
}

/** A credential's audit entry: names, places and ids. ⚠ NEVER THE VALUE, or anything about it such as its length. */
function credentialAudit(view: HostCredentialView, used: Record<string, unknown> = {}): { type: string; id: string; label: string; metadata: Record<string, unknown> } {
  return {
    type: "host-credential", id: view.id, label: view.name,
    metadata: { kind: view.kind, target: view.target, targets: view.targets, hosts: view.hosts.map((host) => host.hostId), revision: view.revision, ...used },
  };
}

/** What an audit row says of the extra permission a key used; nothing for a person. */
export function usedAudit(used: HeldPermission | null | undefined): Record<string, unknown> {
  return used ? permissionAudit(used) : {};
}

/** The scope whose AI CLI installs this request reads, or, with `manage`, changes. A desktop app has none. */
async function aiCliScope(services: PdmuxServices, request: Request, manage: boolean): Promise<{ session: AuthSession; scope: string; used: Record<string, unknown> }> {
  if (isDesktopRuntime()) throw new AppException("AI_CLI_UNAVAILABLE", "The desktop app does not install AI programs on hosts", 404);
  const session = await sessionFor(services, request);
  const used = usedAudit(manage ? await assertMayManageAiClis(session, services.keyPermissions) : null);
  return { session, scope: resolveScopeId(session), used };
}

/** What an action done through a team share adds to its audit row: the team that let it through. Nothing for the caller's own scope. */
/** Reached through a team share at `view`: the host's paths are kept to `operate`. */
function atView(access: AccessDecision): boolean {
  return access.via === "team" && access.level === "view";
}

/** A repository without its absolute path on the host, or git's error about it (which names paths); its name stays. */
function withoutRepoPath<T extends { path: string; error?: unknown }>(repo: T): Omit<T, "path" | "error"> {
  const { path: _path, error: _error, ...rest } = repo;
  return rest;
}

export function sharedVia(access: AccessDecision): Record<string, unknown> {
  return access.via === "team" ? { via: { teamId: access.teamId, level: access.level, homeScope: access.homeScope } } : {};
}

function assertFilePath(path: string): string {
  if (path.length > FS_CAPS.maxPathChars) {
    throw new AppException("FILE_PATH_INVALID", "Invalid file path", 400);
  }
  return path;
}

function requireFilePath(path: string): string {
  const clean = assertFilePath(path);
  if (clean.length === 0) {
    throw new AppException("FILE_PATH_REQUIRED", "A file path is required", 400);
  }
  return clean;
}

/**
 * `?root=temp` on a read: `path` is an absolute path under the host's temporary folder, as a resolve
 * answer's `temp` named it. Only the two reading routes take it; any other value is the home.
 */
function fileRoot(value: unknown): boolean {
  return value === "temp";
}

/**
 * `?session=<ref>&path=<p1>&path=<p2>…` for the resolve route.
 *
 * Read from the raw search parameters because `path` repeats, and a query parser
 * that keeps only the last value would silently ask about one path of eight.
 */
function resolveQuery(params: URLSearchParams): { sessionRef: string; paths: string[] } {
  const sessionRef = params.get("session") ?? "";
  const paths = params.getAll("path");
  if (sessionRef.length === 0 || sessionRef.length > FS_RESOLVE_CAPS.maxSessionChars) {
    throw new AppException("FILE_RESOLVE_INVALID", "A terminal session is required", 400);
  }
  if (paths.length === 0 || paths.length > FS_RESOLVE_CAPS.maxPaths
    || paths.some((path) => path.length === 0 || path.length > FS_RESOLVE_CAPS.maxPathChars)) {
    throw new AppException("FILE_RESOLVE_INVALID", `Between 1 and ${FS_RESOLVE_CAPS.maxPaths} paths are required`, 400);
  }
  return { sessionRef, paths };
}

/**
 * The session a picture is for, from `?backend=&sessionId=&tmuxId=`: the body is the picture. The names are those of the
 * other session routes' bodies. Any other parameter is not read.
 */
function pictureTarget(request: Request): MuxSessionDto & { sessionKey: string } {
  const query = new URL(request.url).searchParams;
  const named = ["backend", "sessionId", "tmuxId"].flatMap((name) => (query.has(name) ? [[name, query.get(name)]] : []));
  const target = dto(MuxSessionDto, Object.fromEntries(named));
  return { ...target, sessionKey: target.backend === "native" ? target.sessionId ?? "" : "" };
}

/** A malformed or multipart range is ignored; valid unsatisfiable ranges return 416. */
function fileRange(header: string | null, size: number): { start: number; end: number; partial: boolean } | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec((header ?? "").trim());
  if (!match || (!match[1] && !match[2])) return { start: 0, end: size - 1, partial: false };
  const first = match[1] ? Number(match[1]) : null;
  const last = match[2] ? Number(match[2]) : null;
  if ((first !== null && !Number.isSafeInteger(first)) || (last !== null && !Number.isSafeInteger(last))) return null;
  const start = first ?? Math.max(0, size - (last ?? 0));
  const end = first === null || last === null ? size - 1 : Math.min(last, size - 1);
  if (size === 0 || start >= size || start > end || (first === null && last === 0)) return null;
  return { start, end, partial: true };
}

export async function audit<T>(
  services: PdmuxServices,
  request: Request,
  session: AuthSession,
  action: string,
  operation: () => Promise<T> | T,
  target: (result: T) => {
    type?: string;
    id?: string;
    label?: string;
    metadata?: Record<string, unknown>;
  },
): Promise<T> {
  const result = await operation();
  await services.audit.recordRequest(action, request, session, target(result));
  // Elysia treats class instances as text responses. TypeORM entities therefore
  // became "[object Object]" at this boundary even though arrays of the same rows
  // serialized as JSON. HTTP has no class prototypes, so normalize audited results
  // to their actual wire representation before Elysia chooses a response mapper.
  return JSON.parse(JSON.stringify(result)) as T;
}

export async function sessionFor(services: PdmuxServices, request: Request): Promise<AuthSession> {
  return services.auth.requireSession(request);
}

/** A session for a route that reads or moves a host's files: a key needs the write tier (see requireFileAccess). */
export async function fileSessionFor(services: PdmuxServices, request: Request): Promise<AuthSession> {
  const session = await sessionFor(services, request);
  requireFileAccess(session);
  return session;
}

/** A session for a route whose answer is file content from a host (a working diff, a patch, a blob): a key needs the write tier. */
export async function contentSessionFor(services: PdmuxServices, request: Request): Promise<AuthSession> {
  return fileSessionFor(services, request);
}

function fileDownload(
  services: PdmuxServices,
  request: Request,
  access: AccessDecision,
  hostId: string,
  path: string,
  inline: boolean,
  temp: boolean,
): Promise<Response> {
  return (async () => {
    const scope = access.homeScope;
    const clean = requireFilePath(path);
    const name = clean.split("/").pop() ?? "download";
    const mime = mimeOf(name);
    const requested = /^bytes=(\d+)-(\d*)$/.exec((request.headers.get("range") ?? "").trim());
    const candidate = Number(requested?.[1] ?? 0);
    const from = Number.isSafeInteger(candidate) && candidate >= 0 ? candidate : 0;
    const requestedEnd = requested?.[2] ? Number(requested[2]) : null;
    const firstLength = requestedEnd !== null && Number.isSafeInteger(requestedEnd) && requestedEnd >= from
      ? Math.min(FS_CHUNK_BYTES, requestedEnd - from + 1) : FS_CHUNK_BYTES;
    const first = await services.agentFiles.chunk(scope, hostId, clean, from, firstLength, temp);
    if (first.error) throw new AppException("FILE_READ_FAILED", first.error, 502);
    const range = fileRange(request.headers.get("range"), first.size);
    if (!range) return new Response(null, { status: 416, headers: { "content-range": `bytes */${first.size}`, "accept-ranges": "bytes" } });

    let offset = range.start;
    let slice: typeof first | null = range.start === from ? first : null;
    let stopped = request.signal.aborted;
    const stop = (): void => { stopped = true; request.signal.removeEventListener("abort", stop); };
    request.signal.addEventListener("abort", stop, { once: true });
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller): Promise<void> {
        if (stopped || offset > range.end) { stop(); controller.close(); return; }
        try {
          const current = slice ?? await services.agentFiles.chunk(scope, hostId, clean, offset, Math.min(FS_CHUNK_BYTES, range.end - offset + 1), temp);
          slice = null;
          if (stopped) { controller.close(); return; }
          if (current.error) throw new Error(current.error);
          const raw = Buffer.from(current.data, "base64").subarray(0, range.end - offset + 1);
          if (raw.length === 0) throw new Error("File changed during download");
          controller.enqueue(raw);
          offset += raw.length;
          if (offset > range.end) { stop(); controller.close(); }
        } catch (error) { stop(); controller.error(error); }
      },
      cancel(): void { stop(); },
    }, { highWaterMark: 0 });
    const asInline = inline && inlineSafe(mime);
    const headers = new Headers({
      "accept-ranges": "bytes",
      "x-content-type-options": "nosniff",
      "content-type": mime,
      "content-disposition": `${asInline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(name)}`,
      "content-length": String(Math.max(range.end - range.start + 1, 0)),
    });
    if (range.partial) headers.set("content-range", `bytes ${range.start}-${range.end}/${first.size}`);
    return new Response(stream, { status: range.partial ? 206 : 200, headers });
  })();
}

async function fileUpload(
  services: PdmuxServices,
  request: Request,
  session: AuthSession,
  access: AccessDecision,
  hostId: string,
  path: string,
): Promise<Awaited<ReturnType<PdmuxServices["agentFiles"]["put"]>>> {
  const clean = requireFilePath(path);
  const scope = access.homeScope;
  const reader = request.body?.getReader();
  let pending = Buffer.alloc(0);
  let offset = 0;
  let create = true;
  let last: Awaited<ReturnType<PdmuxServices["agentFiles"]["put"]>> | null = null;

  while (reader) {
    const next = await reader.read();
    if (next.done) break;
    pending = Buffer.concat([pending, Buffer.from(next.value)]);
    while (pending.length >= FS_CHUNK_BYTES) {
      const chunk = pending.subarray(0, FS_CHUNK_BYTES);
      pending = pending.subarray(FS_CHUNK_BYTES);
      last = await services.agentFiles.put(scope, hostId, clean, offset, chunk, create);
      if (last.error) throw new AppException("FILE_WRITE_FAILED", last.error, 502);
      offset += chunk.length;
      create = false;
    }
  }
  if (pending.length > 0 || last === null) {
    last = await services.agentFiles.put(scope, hostId, clean, offset, pending, create);
    if (last.error) throw new AppException("FILE_WRITE_FAILED", last.error, 502);
  }
  await services.audit.recordRequest("host.files.upload", request, session, {
    type: "host",
    id: hostId,
    label: clean,
    ...(access.via === "team" ? { metadata: sharedVia(access) } : {}),
  });
  return last;
}

export const pdmuxHttpPlugin: AppPlugin = (context) => {
  const services = context.services.resolve(PDMUX);
  const memberships = context.services.tryResolve(MEMBERSHIPS);
  const isMember: MemberCheck | undefined = memberships
    ? async (userId, organizationId) => (await memberships.organizationRoles(userId, organizationId)) !== null
    : undefined;
  const desktop = context.services.tryResolve(DESKTOP);
  const shares = sharesFor(context, services);
  // Whole hosts shared to the person through a team; none where there are no teams (the desktop app).
  // Each is heard only while the access decision still grants it (owner still in the team, switch on).
  const team = memberships ? fleetTeamReach(services.access, sharedHostCandidates(services.dataSource, memberships)) : undefined;
  const chats = memberships ? chatReach(services.conversations, async (session) => [...await shares.sharedHosts(session), ...await shares.sharedSessions(session)]) : undefined;
  return new Elysia({ name: "pdmux.http" })
    .use(sharesHttpPlugin(context))
    .use(peopleHttpPlugin(context))
    .use(keyTeamsHttpPlugin(context))
    // The agent kit is read from the image, so it is served while the database is down.
    .get("/agent-kit/manifest", () => services.agentKit.manifest(), {
      detail: { hide: true },
    })
    .get("/agent-kit", () => services.agentKit.download(), {
      detail: { hide: true },
    })
    // Every route below needs pdmux's database. Elysia applies this hook only to
    // routes registered after it, in this plugin.
    .onBeforeHandle(() => services.database.assertReady())
    .onBeforeHandle(refuseUnstorableInput)
    .onBeforeHandle(({ request, body }) => desktop?.forward(request, body))
    .onAfterResponse(({ request }) => desktop?.release(request))
    .onError(({ request }) => { desktop?.release(request); })
    .get("/fleet/events", ({ request, server }) => {
      server?.timeout(request, 0);
      return fleetEventResponse(request, {
        auth: services.auth, hosts: services.hosts, events: services.hostEvents, shutdown: context.shutdown, isMember, team, chats,
      });
    })
    .get("/fleet/scope", async ({ request }) => {
      const session = await sessionFor(services, request);
      return { personal: isPersonalScope(session), canManage: canManageFleet(session) };
    })
    // The personal notice feed (docs/NOTIFICATIONS.md). No cursor: no items and the cursor of
    // now, so a client starts from now and never replays what it was not open for.
    .get("/notifications", async ({ request, query }) => {
      const session = await sessionFor(services, request);
      // An approval reaches only those who may answer it, by the approvals list's own rule.
      return services.personalFeed.page(resolveScopeId(session), query.after ?? null, approvalReaderOf(session));
    }, { query: t.Object({ after: t.Optional(t.String({ maxLength: 64 })) }) })
    .get("/fleet/settings", async ({ request }) => {
      const session = await sessionFor(services, request);
      return services.fleetSettings.resolve(resolveScopeId(session));
    })
    .put("/fleet/settings", async ({ request, body }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      const update = dto(UpdateFleetSettingsDto, body);
      return audit(services, request, session, "fleet.settings.update", () =>
        services.fleetSettings.update(resolveScopeId(session), update),
      (result) => ({ type: "fleet-settings", metadata: { settings: result } }));
    })
    // The scope's AI programs: everyone reads them (the workflow editor offers them),
    // changing them is the fleet's administrators', like the rest of what agents run.
    .get("/ai-programs", async ({ request }) => {
      const session = await sessionFor(services, request);
      const scope = resolveScopeId(session);
      return { programs: await services.aiPrograms.list(scope), catalog: await services.aiPrograms.catalog(scope) };
    })
    .post("/ai-programs", async ({ request, body, set }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      set.status = 201;
      return audit(services, request, session, "ai-program.create", () =>
        services.aiPrograms.create(resolveScopeId(session), dto(AiProgramDto, body)),
      (result) => ({ type: "ai-program", id: result.id, label: result.spec.id, metadata: { command: result.spec.command } }));
    })
    .put("/ai-programs/:id", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      return audit(services, request, session, "ai-program.update", () =>
        services.aiPrograms.update(resolveScopeId(session), params.id, dto(AiProgramDto, body)),
      (result) => ({ type: "ai-program", id: result.id, label: result.spec.id, metadata: { command: result.spec.command } }));
    })
    .delete("/ai-programs/:id", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      return audit(services, request, session, "ai-program.delete", () =>
        services.aiPrograms.remove(resolveScopeId(session), params.id),
      (result) => ({ type: "ai-program", id: result.id, label: result.programId }));
    })
    // The AI CLIs pdmux installs on the scope's hosts (docs/CONTRACTS.md C10): everyone reads them, a signed-in fleet
    // administrator changes them, or a key of theirs with `hosts:ai-cli`.
    .get("/ai-cli-installs", async ({ request }) => {
      const { scope } = await aiCliScope(services, request, false);
      const list = await services.aiCliInstalls.list(scope);
      return services.aiCliReadiness?.withSignIns(list) ?? list;
    })
    // Asks the vendor and changes nothing, so it leaves no audit entry; the same person as for the change itself.
    .post("/ai-cli-installs/preview", async ({ request, body }) => {
      const { session, scope } = await aiCliScope(services, request, true);
      const { programId, ...input } = dto(PreviewAiCliInstallDto, body);
      return services.aiCliInstalls.preview(scope, programId, input, userId(session));
    })
    .put("/ai-cli-installs/:programId", async ({ request, params, body }) => {
      const { session, scope, used } = await aiCliScope(services, request, true);
      const input = dto(SetAiCliInstallDto, body);
      const { install } = await audit(services, request, session, "ai-cli.set", () =>
        services.aiCliInstalls.set(scope, params.programId, input, userId(session)),
      ({ before, install }) => ({
        type: "ai-cli", id: install.programId, label: install.programId,
        metadata: { before, after: install.version, checkedBy: install.checkedBy, revision: install.revision, targets: install.targets, hosts: install.hosts.map((host) => host.hostId), ...used },
      }));
      return install;
    })
    .delete("/ai-cli-installs/:programId", async ({ request, params }) => {
      const { session, scope, used } = await aiCliScope(services, request, true);
      const { programId } = await audit(services, request, session, "ai-cli.remove", () =>
        services.aiCliInstalls.remove(scope, params.programId),
      ({ programId, before, hosts }) => ({ type: "ai-cli", id: programId, label: programId, metadata: { before, after: null, hosts, ...used } }));
      return { programId };
    })
    .post("/ai-cli-installs/:programId/apply", async ({ request, params, body }) => {
      const { session, scope, used } = await aiCliScope(services, request, true);
      const input = dto(ApplyAiCliInstallDto, body ?? {});
      return audit(services, request, session, "ai-cli.apply", () =>
        services.aiCliInstalls.apply(scope, params.programId, input.hostId),
      (result) => ({ type: "ai-cli", id: result.programId, label: result.programId, metadata: { hosts: result.hosts.map((host) => host.hostId), ...used } }));
    })
    // The scope's HTTP connections: everyone reads them (the workflow editor offers them),
    // changing them is the fleet's administrators'. Header values go in and never come out.
    .get("/http-connections", async ({ request }) => {
      const session = await sessionFor(services, request);
      return { connections: await services.httpConnections.list(resolveScopeId(session)), mayUseInternal: mayUseInternal(session) };
    })
    .get("/http-connections/:id/stage-values", async ({ request, params, query }) => {
      const session = await sessionFor(services, request);
      assertCanOperateFleet(session);
      const connection = await services.httpConnections.resolveById(resolveScopeId(session), params.id);
      return stageValues(connection, query);
    }, { query: t.Object({
      project: t.Optional(t.String({ maxLength: 255 })),
      owner: t.Optional(t.String({ maxLength: 39 })),
      number: t.Optional(t.String({ maxLength: 16 })),
    }) })
    .post("/http-connections", async ({ request, body, set }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      set.status = 201;
      return audit(services, request, session, "http-connection.create", () =>
        services.httpConnections.create(resolveScopeId(session), dto(HttpConnectionDto, body), session),
      (result) => ({ type: "http-connection", id: result.id, label: result.name, metadata: { origin: result.origin, internal: result.internal, headerCount: result.headerNames.length } }));
    })
    .put("/http-connections/:id", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      return audit(services, request, session, "http-connection.update", () =>
        services.httpConnections.update(resolveScopeId(session), params.id, dto(HttpConnectionDto, body), session),
      (result) => ({ type: "http-connection", id: result.id, label: result.name, metadata: { origin: result.origin, internal: result.internal, headerCount: result.headerNames.length } }));
    })
    .delete("/http-connections/:id", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      return audit(services, request, session, "http-connection.delete", () =>
        services.httpConnections.remove(resolveScopeId(session), params.id),
      (result) => ({ type: "http-connection", id: result.id, label: result.name }));
    })
    // The scope's host credentials (docs/CONTRACTS.md C8): a signed-in fleet administrator's, reading included, or a key's
    // of theirs with `hosts:credentials`. A value goes in, from a person only, and never comes out.
    .get("/host-credentials", async ({ request }) => {
      const { scope } = await credentialScope(services, request);
      return services.hostCredentials.list(scope);
    })
    .post("/host-credentials", async ({ request, body, set }) => {
      const { session, scope } = await credentialScope(services, request);
      // There is no credential without a value.
      assertNoValueFromKey(session, true);
      const input = dto(CreateHostCredentialDto, body);
      const view = await audit(services, request, session, "host-credential.create", () =>
        services.hostCredentials.create(scope, input, userId(session)), (made) => credentialAudit(made));
      set.status = 201;
      return view;
    })
    .put("/host-credentials/:id", async ({ request, params, body }) => {
      const { session, scope, used, granter } = await credentialScope(services, request);
      assertNoValueFromKey(session, Object.hasOwn(record(body), "value"));
      const input = dto(UpdateHostCredentialDto, body);
      return audit(services, request, session, input.value === undefined ? "host-credential.update" : "host-credential.replace", () =>
        services.hostCredentials.update(scope, params.id, input, granter), (view) => credentialAudit(view, used));
    })
    .delete("/host-credentials/:id", async ({ request, params }) => {
      const { session, scope, used, granter } = await credentialScope(services, request);
      const removed = await audit(services, request, session, "host-credential.delete", () =>
        services.hostCredentials.remove(scope, params.id, granter), (view) => credentialAudit(view, used));
      return { id: removed.id, name: removed.name };
    })
    // A read, sent as a POST for its body: which hosts an assignment would reach, before it is saved.
    .post("/host-credentials/preview", async ({ request, body }) => {
      const { scope } = await credentialScope(services, request);
      return services.hostCredentials.preview(scope, dto(PreviewHostCredentialDto, body));
    })
    .post("/host-credentials/:id/apply", async ({ request, params, body }) => {
      const { session, scope, used, granter } = await credentialScope(services, request);
      const input = dto(ApplyHostCredentialDto, body ?? {});
      return audit(services, request, session, "host-credential.apply", () =>
        services.hostCredentials.apply(scope, params.id, input.hostId, granter),
      (result) => ({ type: "host-credential", id: result.id, label: result.name, metadata: { hosts: result.hosts.map((host) => host.hostId), ...used } }));
    })
    .post("/integrations/cloudflare/discover", async ({ request, body }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      const input = dto(DiscoverCloudflareDto, body);
      return services.cloudflare.discover(input.apiToken);
    })
    .get("/integrations/cloudflare", async ({ request }) => {
      const session = await sessionFor(services, request);
      return services.cloudflare.get(resolveScopeId(session));
    })
    .put("/integrations/cloudflare", async ({ request, body }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      const input = dto(PutCloudflareIntegrationDto, body);
      return audit(
        services,
        request,
        session,
        "integration.cloudflare.connect",
        () => services.cloudflare.put(resolveScopeId(session), input),
        (result) => ({
          type: "integration",
          label: "cloudflare",
          metadata: { zone: result.zoneName, baseDomain: result.baseDomain },
        }),
      );
    })
    .delete("/integrations/cloudflare", async ({ request }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      return audit(
        services,
        request,
        session,
        "integration.cloudflare.disconnect",
        () => services.cloudflare.removeConnection(resolveScopeId(session)),
        () => ({ type: "integration", label: "cloudflare" }),
      );
    })
    .get("/hosts", async ({ request, set }) => {
      const session = await sessionFor(services, request);
      const paths = hostPathsFor(session);
      const scope = resolveScopeId(session);
      const from = await desktop?.shownFrom(session);
      const listedHosts = (await services.hosts.list(scope)).map((view) => hostViewForBrowser(view, paths));
      // The desktop module is registered on every server, not only in the desktop app: its word on the
      // active scope's hosts (`origin`) comes first, and team sharing then adds its own field and entries.
      const hosts = desktop ? ((await desktop.views(session, listedHosts)) as typeof listedHosts) : listedHosts;
      // The desktop app itself has no teams: its list is its one scope, whatever a share row says.
      if (isDesktopRuntime()) {
        // ⚠ Not named when a connection started or ended while it was read: it may be a part of either
        // list, and a screen closes the panes of hosts that are missing from a list it can trust.
        const now = await desktop?.shownFrom(session);
        if (from && now && sameShown(from, now)) {
          set.headers[LAYOUT_SET_HEADER] = now.layoutSet;
          set.headers[CONNECTION_HEADER] = now.connection;
        }
        return hosts;
      }
      // The active organization may have changed since the page read its layouts (`GET /prefs` `elsewhere`).
      set.headers[CONNECTION_HEADER] = scope;
      // With team sharing off, or for a key: the one scope the session acts in, exactly as before.
      const sharedWith = await shares.sharedOut(session, "host");
      if (sharedWith === null) return hosts;
      // On, a person's own are their personal scope and the active organization, each entry saying which in
      // `sharing` (`ListSharing`: one nested field, so it cannot collide with a host view's own fields), and
      // their own hosts say which teams they are shared with. The desktop's sync list and MCP read
      // `hosts.list` for one scope and never see the rest.
      const own = <T extends { id: string }>(views: T[], origin: "personal" | "organization"): (T & { sharing: ListSharing })[] =>
        views.map((view) => ({ ...view, sharing: { origin, ...(sharedWith.has(view.id) ? { sharedWith: sharedWith.get(view.id) } : {}) } }));
      const personal = `personal:${userId(session)}`;
      const listed = scope === personal
        ? own(hosts, "personal")
        : [...own(hosts, "organization"), ...own((await services.hosts.list(personal)).map((view) => hostViewForBrowser(view, paths)), "personal")];
      // Then the hosts a team share opens, read in their owner's scope, once each at the best level.
      const shared = [];
      for (const share of await shares.sharedHosts(session)) {
        const view = await services.hosts.getView(share.homeScope, share.hostId).catch(() => null);
        if (view) shared.push({ ...hostViewForBrowser(view, sharedPaths(share.level, paths)), sharing: { origin: "team", share: { teamId: share.teamId, teamName: share.teamName, level: share.level } } satisfies ListSharing });
      }
      return [...listed, ...shared];
    })
    .get("/hosts/:hostId", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      // The host's own scope, or the owner's when a team share opens it (fleet/access.ts).
      const access = await hostAccess(services, session, params.hostId, "GET /hosts/:hostId");
      const paths = hostPathsFor(session);
      return hostViewForBrowser(await services.hosts.getView(access.homeScope, params.hostId), access.via === "team" ? sharedPaths(access.level, paths) : paths);
    })
    .get("/hosts/:hostId/icon/:imageId", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "GET /hosts/:hostId/icon/:imageId");
      const image = await services.hosts.icon(access.homeScope, params.hostId, params.imageId);
      return new Response(new Uint8Array(image), { headers: {
        "content-type": "image/png",
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      } });
    })
    // Names and states only, and still for who manages credentials alone; never through a share.
    .get("/hosts/:hostId/credentials", async ({ request, params }) => {
      const { session } = await credentialScope(services, request);
      const access = await hostAccess(services, session, params.hostId, "GET /hosts/:hostId/credentials");
      return services.hostCredentials.onHost(access.homeScope, params.hostId.toLowerCase());
    })
    // ⚠ THE CODE IS FOR WHO STARTED IT, and the person whose key did: whoever types it in signs the host in to their account.
    .post("/hosts/:hostId/sign-ins", async ({ request, params, body, set }) => {
      const { session, signIns, by } = await signInScope(services, request);
      const access = await hostAccess(services, session, params.hostId, "POST /hosts/:hostId/sign-ins");
      const { program } = dto(StartSignInDto, body);
      const view = await audit(services, request, session, "host.sign-in.start", () => signIns.start(access.homeScope, params.hostId, program, by).catch((error: unknown) => {
        if (error instanceof AppException && error.statusCode === 429) set.headers["retry-after"] = String((error.details as { retryAfterSeconds: number }).retryAfterSeconds);
        throw error;
      }),
        (made) => ({ type: "host", id: made.hostId, metadata: { program: made.program, signInId: made.id, ...usedAudit(by.key?.used ?? null) } }));
      set.status = 201;
      return view;
    })
    .get("/hosts/:hostId/sign-ins/:id", async ({ request, params }) => {
      const { session, signIns, by } = await signInScope(services, request);
      const access = await hostAccess(services, session, params.hostId, "GET /hosts/:hostId/sign-ins/:id");
      return signIns.get(access.homeScope, params.hostId, params.id, by);
    })
    .delete("/hosts/:hostId/sign-ins/:id", async ({ request, params }) => {
      const { session, signIns, by } = await signInScope(services, request);
      const access = await hostAccess(services, session, params.hostId, "DELETE /hosts/:hostId/sign-ins/:id");
      return signIns.cancel(access.homeScope, params.hostId, params.id, by);
    })
    .post("/hosts", async ({ request, body, set }) => {
      const session = await sessionFor(services, request);
      if (changesIcon(body)) assertCanManageFleet(session);
      else assertCanOperateFleet(session);
      const input = dto(CreateHostDto, body);
      const granter = granterOf(session, services.keyPermissions);
      set.status = 201;
      return audit(services, request, session, "host.create", () =>
        services.hosts.createWithEnrollment(resolveScopeId(session), input, userId(session), { granter }),
      (result) => ({
        type: "host",
        id: result.id,
        label: result.label,
        metadata: {
          enrollmentIssued: Boolean(result.enrollment),
          enrollmentId: result.enrollment?.id ?? null,
          ...(result.tags.length > 0 ? { tags: result.tags } : {}),
          ...usedAudit(granter.used),
        },
      }));
    })
    .patch("/hosts/:hostId", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "PATCH /hosts/:hostId", { ownGuard: changesIcon(body) ? assertCanManageFleet : assertCanOperateFleet });
      let tags: { before: string[]; after: string[] } | undefined;
      const granter = granterOf(session, services.keyPermissions);
      return audit(services, request, session, "host.update", () =>
        services.hosts.update(access.homeScope, params.hostId, dto(UpdateHostDto, body), { granter, tagsChanged: (change) => { tags = change; } }),
      (result) => ({ type: "host", id: result.id, label: result.label, ...(tags ? { metadata: { tags, ...usedAudit(granter.used) } } : {}) }));
    })
    .delete("/hosts/:hostId", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "DELETE /hosts/:hostId", { ownGuard: assertCanManageFleet });
      const ending = await shares.ofHost(params.hostId);
      return audit(services, request, session, "host.delete", async () => {
        const { credentialsLeft, ...removed } = await services.hosts.remove(access.homeScope, params.hostId);
        // The foreign key has removed the host's shares with it; this says so in the audit log.
        await shares.end(ending, "resource-deleted", shareActorOf(session));
        // Deleting a host takes no permission for its credentials, so a key is not told their names; the audit log has them.
        return { ...removed, ...(credentialsLeft && !session.apiKey ? { credentialsLeft } : {}) };
      },
      (result) => ({ type: "host", id: result.id, label: result.label }));
    })
    .put("/hosts/:hostId/enabled", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "PUT /hosts/:hostId/enabled", { ownGuard: assertCanManageFleet });
      const input = dto(SetEnabledDto, body);
      return audit(services, request, session, "host.enable", () =>
        services.hosts.setEnabled(access.homeScope, params.hostId, input.enabled),
      (result) => ({ type: "host", id: result.id, label: result.label }));
    })
    .post("/hosts/:hostId/move", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "POST /hosts/:hostId/move", { ownGuard: assertCanManageFleet });
      const input = dto(MoveHostDto, body);
      const ending = await shares.ofHost(params.hostId);
      const granter = granterOf(session, services.keyPermissions);
      return audit(services, request, session, "host.move", async () => {
        const moved = await services.hosts.move(access.homeScope, params.hostId, input.targetEmail, { granter });
        // A share never follows the host to another scope, and moving it back does not bring it back.
        await shares.end(ending, "host-moved", shareActorOf(session));
        return moved;
      },
      (result) => ({
        type: "host",
        id: result.id,
        label: result.label,
        metadata: { targetEmail: input.targetEmail, ...usedAudit(granter.used) },
      }));
    })
    .put("/hosts/reorder", async ({ request, body }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      const input = dto(ReorderHostsDto, body);
      return audit(services, request, session, "host.reorder", () =>
        services.hosts.reorder(resolveScopeId(session), input.ids),
      (result) => ({ type: "host", metadata: { order: result.map((host) => host.id) } }));
    })
    .get("/hosts/:hostId/services", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "GET /hosts/:hostId/services");
      return services.hostServices.list(access.homeScope, params.hostId);
    })
    .post("/hosts/:hostId/services", async ({ request, params, body, set }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "POST /hosts/:hostId/services", { ownGuard: assertCanManageFleet });
      set.status = 201;
      return audit(services, request, session, "host.service.create", () =>
        services.hostServices.create(access.homeScope, params.hostId, dto(CreateHostServiceDto, body)),
      (result) => ({ type: "host-service", id: result.id, label: result.label }));
    })
    .put("/hosts/:hostId/services/reorder", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "PUT /hosts/:hostId/services/reorder", { ownGuard: assertCanManageFleet });
      const input = dto(ReorderHostServicesDto, body);
      return audit(services, request, session, "host.service.reorder", () =>
        services.hostServices.reorder(access.homeScope, params.hostId, input.ids),
      (result) => ({ type: "host-service", metadata: { order: result.map((service) => service.id) } }));
    })
    .patch("/hosts/:hostId/services/:id", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "PATCH /hosts/:hostId/services/:id", { ownGuard: assertCanManageFleet });
      return audit(services, request, session, "host.service.update", () =>
        services.hostServices.update(access.homeScope, params.hostId, params.id, dto(UpdateHostServiceDto, body)),
      (result) => ({ type: "host-service", id: result.id, label: result.label }));
    })
    .delete("/hosts/:hostId/services/:id", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "DELETE /hosts/:hostId/services/:id", { ownGuard: assertCanManageFleet });
      return audit(services, request, session, "host.service.delete", () =>
        services.hostServices.remove(access.homeScope, params.hostId, params.id),
      (result) => ({ type: "host-service", id: result.id, label: result.label }));
    })
    .get("/hosts/:hostId/exposures", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "GET /hosts/:hostId/exposures");
      return services.cloudflare.listForHost(access.homeScope, params.hostId);
    })
    .post("/hosts/:hostId/services/:id/exposures", async ({ request, params, body, set }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "POST /hosts/:hostId/services/:id/exposures", { ownGuard: assertCanManageFleet });
      set.status = 201;
      const input = dto(CreateServiceExposureDto, body);
      return audit(
        services,
        request,
        session,
        "host.service.exposure.create",
        () => services.cloudflare.createExposure(access.homeScope, params.hostId, params.id, input),
        (result) => ({
          type: "service-exposure",
          id: result.id,
          label: result.hostname,
          metadata: { provider: result.provider, mode: result.mode, originScheme: result.originScheme },
        }),
      );
    })
    .patch("/hosts/:hostId/services/:id/exposures/:exposureId", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "PATCH /hosts/:hostId/services/:id/exposures/:exposureId", { ownGuard: assertCanManageFleet });
      const input = dto(UpdateServiceExposureDto, body);
      return audit(
        services,
        request,
        session,
        "host.service.exposure.update",
        () => services.cloudflare.updateExposure(
          access.homeScope,
          params.hostId,
          params.id,
          params.exposureId,
          input,
        ),
        (result) => ({
          type: "service-exposure",
          id: result.id,
          label: result.hostname,
          metadata: { provider: result.provider, mode: result.mode, originScheme: result.originScheme },
        }),
      );
    })
    .delete("/hosts/:hostId/services/:id/exposures/:exposureId", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "DELETE /hosts/:hostId/services/:id/exposures/:exposureId", { ownGuard: assertCanManageFleet });
      return audit(
        services,
        request,
        session,
        "host.service.exposure.delete",
        () => services.cloudflare.removeExposure(
          access.homeScope,
          params.hostId,
          params.id,
          params.exposureId,
        ),
        (result) => ({ type: "service-exposure", id: result.id, label: result.hostname }),
      );
    })
    .get("/hosts/:hostId/git-roots", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "GET /hosts/:hostId/git-roots");
      return services.hostGitRoots.list(access.homeScope, params.hostId);
    })
    .post("/hosts/:hostId/git-roots", async ({ request, params, body, set }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "POST /hosts/:hostId/git-roots", { ownGuard: assertCanManageFleet });
      set.status = 201;
      return audit(services, request, session, "host.gitroot.create", () =>
        services.hostGitRoots.create(access.homeScope, params.hostId, dto(CreateHostGitRootDto, body)),
      (result) => ({ type: "host-git-root", id: result.id, label: result.path }));
    })
    .patch("/hosts/:hostId/git-roots/:id", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "PATCH /hosts/:hostId/git-roots/:id", { ownGuard: assertCanManageFleet });
      return audit(services, request, session, "host.gitroot.update", () =>
        services.hostGitRoots.update(access.homeScope, params.hostId, params.id, dto(UpdateHostGitRootDto, body)),
      (result) => ({ type: "host-git-root", id: result.id, label: result.path }));
    })
    .delete("/hosts/:hostId/git-roots/:id", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "DELETE /hosts/:hostId/git-roots/:id", { ownGuard: assertCanManageFleet });
      return audit(services, request, session, "host.gitroot.delete", () =>
        services.hostGitRoots.remove(access.homeScope, params.hostId, params.id),
      (result) => ({ type: "host-git-root", id: result.id, label: result.path }));
    })
    .get("/hosts/:hostId/repos", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "GET /hosts/:hostId/repos");
      const repos = await services.git.listRepos(access.homeScope, params.hostId);
      return atView(access) ? repos.map(withoutRepoPath) : repos;
    })
    .get("/hosts/:hostId/repos/:repoId", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "GET /hosts/:hostId/repos/:repoId");
      const graph = await services.git.graph(access.homeScope, params.hostId, params.repoId);
      return atView(access) ? { ...graph, repo: withoutRepoPath(graph.repo) } : graph;
    })
    .get("/hosts/:hostId/repos/:repoId/working-diff", async ({ request, params }) => {
      const session = await contentSessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "GET /hosts/:hostId/repos/:repoId/working-diff");
      return services.git.workingDiff(access.homeScope, params.hostId, params.repoId);
    })
    .get("/hosts/:hostId/repos/:repoId/commits/:sha/detail", async ({ request, params }) => {
      const session = await contentSessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "GET /hosts/:hostId/repos/:repoId/commits/:sha/detail");
      return services.git.commitDetail(access.homeScope, params.hostId, params.repoId, params.sha);
    })
    .get("/hosts/:hostId/repos/:repoId/commits/:sha/tree", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "GET /hosts/:hostId/repos/:repoId/commits/:sha/tree");
      return services.git.commitTree(access.homeScope, params.hostId, params.repoId, params.sha);
    })
    .get("/hosts/:hostId/repos/:repoId/commits/:sha/blob", async ({ request, params, query }) => {
      const session = await contentSessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "GET /hosts/:hostId/repos/:repoId/commits/:sha/blob");
      return services.git.commitBlob(
        access.homeScope,
        params.hostId,
        params.repoId,
        params.sha,
        stringValue(query.path),
      );
    })
    .get("/hosts/:hostId/metrics", async ({ request, params, query }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "GET /hosts/:hostId/metrics");
      const scope = access.homeScope;
      const host = await services.hosts.get(scope, params.hostId);
      const settings = await services.fleetSettings.resolve(scope);
      const requested = Number.parseInt(stringValue(query.window, "3600"), 10);
      const windowSec = Math.min(7 * 24 * 60 * 60, Math.max(settings.metricStepSec, Number.isFinite(requested) ? requested : 3600));
      const series = await services.metrics.series(host.id, { windowSec, stepSec: settings.metricStepSec });
      return { hostId: host.id, ...series, latest: await services.metrics.latest(host.id) };
    })
    .post("/hosts/:hostId/collect", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "POST /hosts/:hostId/collect", { ownGuard: assertCanManageFleet });
      const what = record(body).what;
      if (!isCollectTarget(what)) {
        throw new AppException("VALIDATION_ERROR", "Invalid collection target", 400);
      }
      const host = await services.hosts.get(access.homeScope, params.hostId);
      const result = await collectNow(services, host.id, what);
      await services.audit.recordRequest("agent.collect", request, session, {
        type: "host",
        id: host.id,
        metadata: { what, ...sharedVia(access) },
      });
      return result;
    })
    .post("/agent/enroll", async ({ request, body, set }) => {
      const input = dto(EnrollAgentDto, body);
      set.status = 201;
      const result = await services.agentEnrollments.redeem(
        input.code,
        clientAddressOf(request.headers) ?? null,
      );
      return result;
    })
    .get("/agent-auth-failures", async ({ request }) => {
      await services.auth.requireAdmin(request);
      return services.agentAuthFailures.recent();
    })
    .post("/hosts/:hostId/enrollments", async ({ request, params, body, set }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "POST /hosts/:hostId/enrollments", { ownGuard: assertCanOperateFleet });
      const input = dto(CreateAgentEnrollmentDto, body);
      const granter = granterOf(session, services.keyPermissions);
      set.status = 201;
      return audit(services, request, session, "agent.enrollment.create", () =>
        services.agentEnrollments.create(
          access.homeScope,
          params.hostId,
          userId(session),
          input.tokenExpiresInDays ?? null,
          granter,
        ),
      (result) => ({
        type: "agent-enrollment",
        id: result.id,
        metadata: { hostId: result.hostId, expiresAt: result.expiresAt, ...usedAudit(granter.used) },
      }));
    })
    .get("/hosts/:hostId/enrollments/current", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "GET /hosts/:hostId/enrollments/current", { ownGuard: assertMayReadFleetSetup });
      return services.agentEnrollments.current(access.homeScope, params.hostId);
    })
    .delete("/hosts/:hostId/enrollments/:id", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "DELETE /hosts/:hostId/enrollments/:id", { ownGuard: assertCanManageFleet });
      return audit(services, request, session, "agent.enrollment.revoke", () =>
        services.agentEnrollments.revoke(access.homeScope, params.hostId, params.id),
      (result) => ({ type: "agent-enrollment", id: result.id }));
    })
    .get("/hosts/:hostId/tokens", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "GET /hosts/:hostId/tokens", { ownGuard: assertMayReadFleetSetup });
      return services.agentTokens.list(access.homeScope, params.hostId);
    })
    .post("/hosts/:hostId/tokens", async ({ request, params, body, set }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "POST /hosts/:hostId/tokens", { ownGuard: assertCanOperateFleet });
      const input = dto(CreateAgentTokenDto, body);
      const granter = granterOf(session, services.keyPermissions);
      set.status = 201;
      return audit(services, request, session, "agent.token.create", () =>
        services.agentTokens.mint(access.homeScope, params.hostId, input.name, input.expiresInDays ?? null, granter),
      (result) => ({ type: "agent-token", id: result.id, label: result.name, ...(granter.used ? { metadata: { hostId: params.hostId, ...usedAudit(granter.used) } } : {}) }));
    })
    .post("/hosts/:hostId/tokens/:id/rotate", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "POST /hosts/:hostId/tokens/:id/rotate", { ownGuard: assertCanManageFleet });
      const granter = granterOf(session, services.keyPermissions);
      return audit(services, request, session, "agent.token.rotate", () =>
        services.agentTokens.rotate(access.homeScope, params.hostId, params.id, granter),
      (result) => ({ type: "agent-token", id: result.id, label: result.name, ...(granter.used ? { metadata: { hostId: params.hostId, ...usedAudit(granter.used) } } : {}) }));
    })
    .delete("/hosts/:hostId/tokens/:id", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "DELETE /hosts/:hostId/tokens/:id", { ownGuard: assertCanManageFleet });
      return audit(services, request, session, "agent.token.revoke", () =>
        services.agentTokens.revoke(access.homeScope, params.hostId, params.id),
      (result) => ({ type: "agent-token", id: result.id, label: result.name }));
    })
    .post("/hosts/:hostId/agent/update", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "POST /hosts/:hostId/agent/update", { ownGuard: assertCanOperateFleet });
      const input = dto(UpdateAgentDto, body);
      return audit(services, request, session, "agent.update", () =>
        services.agentUpdates.updateHost(access.homeScope, params.hostId, {
          version: input.version ?? null,
          force: input.force ?? false,
        }),
      (result) => ({
        type: "host",
        id: result.hostId,
        label: result.label,
        metadata: { commandId: result.commandId, version: result.version, sha256: result.sha256 },
      }));
    })
    .post("/fleet/agent/update", async ({ request, body }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      const input = dto(FleetUpdateAgentDto, body);
      return audit(services, request, session, "agent.update.fleet", () =>
        services.agentUpdates.updateFleet(resolveScopeId(session), input),
      (result) => ({
        type: "fleet",
        metadata: {
          version: result.version,
          requested: result.requested,
          started: result.started.map((command) => command.hostId),
          failed: result.failed,
          notAttempted: result.notAttempted,
          stopped: result.stopped,
          summary: result.summary,
        },
      }));
    })
    .get("/hosts/:hostId/file-transfers", async ({ request, params }) => {
      const session = await fileSessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "GET /hosts/:hostId/file-transfers");
      return services.fileTransfers.list(transferOwner(session, params.hostId, access.homeScope));
    })
    .post("/hosts/:hostId/file-transfers", async ({ request, params, body }) => {
      const session = await fileSessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "POST /hosts/:hostId/file-transfers");
      return audit(services, request, session, "host.files.transfer.create",
        () => services.fileTransfers.create(transferOwner(session, params.hostId, access.homeScope), body),
        (result) => ({ type: "host", id: params.hostId, metadata: { transferId: result.id, direction: result.direction } }));
    }, { body: createTransferBody })
    .get("/hosts/:hostId/file-transfers/:id", async ({ request, params }) => {
      const session = await fileSessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "GET /hosts/:hostId/file-transfers/:id");
      return { ...await services.fileTransfers.get(transferOwner(session, params.hostId, access.homeScope), params.id) };
    })
    .delete("/hosts/:hostId/file-transfers/:id", async ({ request, params, server }) => {
      const session = await fileSessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "DELETE /hosts/:hostId/file-transfers/:id");
      // Removal waits for the host's transfer lock, which a commit can hold for minutes.
      server?.timeout(request, 0);
      return audit(services, request, session, "host.files.transfer.remove",
        () => services.fileTransfers.remove(transferOwner(session, params.hostId, access.homeScope), params.id),
        () => ({ type: "host", id: params.hostId, metadata: { transferId: params.id } }));
    })
    .get("/hosts/:hostId/file-transfers/:id/entries", async ({ request, params }) => {
      const session = await fileSessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "GET /hosts/:hostId/file-transfers/:id/entries");
      return services.fileTransfers.entries(transferOwner(session, params.hostId, access.homeScope), params.id);
    })
    .post("/hosts/:hostId/file-transfers/:id/manifest", async ({ request, params, body }) => {
      const session = await fileSessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "POST /hosts/:hostId/file-transfers/:id/manifest");
      return { ...await services.fileTransfers.manifest(transferOwner(session, params.hostId, access.homeScope), params.id, body.entries) };
    }, { body: manifestBody })
    .post("/hosts/:hostId/file-transfers/:id/control", async ({ request, params, body }) => {
      const session = await fileSessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "POST /hosts/:hostId/file-transfers/:id/control");
      return audit(services, request, session, "host.files.transfer.control",
        () => services.fileTransfers.control(transferOwner(session, params.hostId, access.homeScope), params.id, body.action),
        (result) => ({ type: "host", id: params.hostId, metadata: { transferId: result.id, action: body.action } }));
    }, { body: controlBody })
    .post("/hosts/:hostId/file-transfers/:id/entries/:entryId/reconcile", async ({ request, params, server }) => {
      const session = await fileSessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "POST /hosts/:hostId/file-transfers/:id/entries/:entryId/reconcile");
      server?.timeout(request, 0);
      return { ...await services.fileTransfers.reconcile(transferOwner(session, params.hostId, access.homeScope), params.id, params.entryId) };
    })
    .post("/hosts/:hostId/file-transfers/:id/entries/:entryId/decision", async ({ request, params, body, server }) => {
      const session = await fileSessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "POST /hosts/:hostId/file-transfers/:id/entries/:entryId/decision");
      server?.timeout(request, 0);
      return { ...await services.fileTransfers.decide(transferOwner(session, params.hostId, access.homeScope), params.id, params.entryId, body.action) };
    }, { body: decisionBody })
    .put("/hosts/:hostId/file-transfers/:id/entries/:entryId/chunk", async ({ request, params, server }) => {
      const session = await fileSessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "PUT /hosts/:hostId/file-transfers/:id/entries/:entryId/chunk");
      server?.timeout(request, 60);
      const owner = transferOwner(session, params.hostId, access.homeScope);
      await services.fileTransfers.get(owner, params.id);
      const bytes = await transferChunkBody(request);
      server?.timeout(request, 0);
      return { ...await services.fileTransfers.chunk(owner, params.id, params.entryId,
        Number(request.headers.get("x-transfer-offset") ?? "NaN"), request.headers.get("x-transfer-sha256") ?? "", bytes) };
    }, { parse: "none" })
    .post("/hosts/:hostId/file-transfers/:id/entries/:entryId/commit", async ({ request, params, server }) => {
      const session = await fileSessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "POST /hosts/:hostId/file-transfers/:id/entries/:entryId/commit");
      server?.timeout(request, 0);
      return audit(services, request, session, "host.files.transfer.commit",
        () => services.fileTransfers.commit(transferOwner(session, params.hostId, access.homeScope), params.id, params.entryId),
        (result) => ({ type: "host", id: params.hostId, metadata: { transferId: params.id, entryId: result.id } }));
    })
    .get("/hosts/:hostId/file-transfers/:id/download", async ({ request, params }) => {
      const session = await fileSessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "GET /hosts/:hostId/file-transfers/:id/download");
      return services.fileTransfers.download(transferOwner(session, params.hostId, access.homeScope), params.id, request);
    })
    .get("/hosts/:hostId/files", async ({ request, params, query }) => {
      const session = await fileSessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "GET /hosts/:hostId/files");
      return services.agentFiles.list(access.homeScope, params.hostId, assertFilePath(stringValue(query.path)));
    })
    .get("/hosts/:hostId/files/content", async ({ request, params, query }) => {
      const session = await fileSessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "GET /hosts/:hostId/files/content");
      return services.agentFiles.read(access.homeScope, params.hostId, requireFilePath(stringValue(query.path)), fileRoot(query.root));
    })
    .get("/hosts/:hostId/files/resolve", async ({ request, params }) => {
      const session = await fileSessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "GET /hosts/:hostId/files/resolve");
      const { sessionRef, paths } = resolveQuery(new URL(request.url).searchParams);
      return { entries: await services.agentFiles.resolve(access.homeScope, params.hostId, sessionRef, paths) };
    })
    .get("/hosts/:hostId/files/download", async ({ request, params, query }) => {
      const session = await fileSessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "GET /hosts/:hostId/files/download");
      return fileDownload(services, request, access, params.hostId, stringValue(query.path), query.inline === "1", fileRoot(query.root));
    })
    .post("/hosts/:hostId/files/upload", async ({ request, params, query }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "POST /hosts/:hostId/files/upload");
      return fileUpload(services, request, session, access, params.hostId, stringValue(query.path));
    }, { parse: "none" })
    .delete("/hosts/:hostId/files", async ({ request, params, query }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "DELETE /hosts/:hostId/files");
      const path = requireFilePath(stringValue(query.path));
      const result = await services.agentFiles.remove(
        access.homeScope,
        params.hostId,
        path,
        query.recursive === "1",
      );
      await services.audit.recordRequest("host.files.delete", request, session, {
        type: "host",
        id: params.hostId,
        label: path,
        metadata: { recursive: query.recursive === "1", ...sharedVia(access) },
      });
      return result;
    })
    .get("/prefs", async ({ request }) => {
      const session = await sessionFor(services, request);
      const prefs = await services.prefs.read(userId(session));
      // ⚠ Not for a key: it acts in its one scope, and this names hosts of the person's others.
      if (session.apiKey || !services.layoutHosts) return prefs;
      const connection = resolveScopeId(session);
      return { ...prefs, elsewhere: { connection, ...(await services.layoutHosts.elsewhere(userId(session), connection, prefs.layouts.map((layout) => layout.payload))) } };
    })
    .post("/prefs/layouts", async ({ request, body }) => {
      const session = await sessionFor(services, request);
      const input = dto(CreateLayoutDto, body);
      return services.prefs.createLayout(userId(session), input.label, input.payload, layoutWriter(request), layoutMadeOn(request));
    })
    .put("/prefs/layouts/:name", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      const input = dto(PutLayoutDto, body);
      return services.prefs.saveScreenLayout(userId(session), params.name, input.payload, input.isDefault, layoutWriter(request), input.baseRevision, layoutMadeOn(request));
    })
    .patch("/prefs/layouts/:name", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      const input = dto(UpdateLayoutDto, body);
      return services.prefs.renameLayout(userId(session), params.name, input.label, layoutWriter(request), layoutMadeOn(request));
    })
    .delete("/prefs/layouts/:name", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      return services.prefs.removeLayout(userId(session), params.name, layoutWriter(request), layoutMadeOn(request));
    })
    .put("/prefs/hosts/:hostId", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "PUT /prefs/hosts/:hostId");
      const input = dto(PutHostPrefDto, body);
      return services.prefs.putHostPref(userId(session), access.homeScope, params.hostId, input.widgets);
    })
    .post("/terminal/:hostId/copy-mode", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      await hostAccess(services, session, params.hostId, "POST /terminal/:hostId/copy-mode");
      return services.terminalMux.copyMode(session, params.hostId, dto(MuxCopyModeDto, body));
    })
    .post("/terminal/:hostId/sessions/rename", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      await hostAccess(services, session, params.hostId, "POST /terminal/:hostId/sessions/rename");
      const input = dto(MuxRenameDto, body);
      return audit(services, request, session, "terminal.rename",
        () => services.terminalMux.rename(session, params.hostId, input),
        () => ({ type: "host", id: params.hostId, metadata: { backend: input.backend, sessionId: input.sessionId, tmuxId: input.tmuxId, name: input.name } }));
    })
    .post("/terminal/:hostId/sessions/terminate", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      await hostAccess(services, session, params.hostId, "POST /terminal/:hostId/sessions/terminate");
      const input = dto(MuxSessionDto, body);
      return audit(services, request, session, "terminal.terminate",
        () => services.terminalMux.terminate(session, params.hostId, input),
        () => ({ type: "host", id: params.hostId, metadata: { backend: input.backend, sessionId: input.sessionId, tmuxId: input.tmuxId } }));
    })
    .post("/terminal/:hostId/sessions/picture", async ({ request, params, server }) => {
      const session = await fileSessionFor(services, request);
      const { backend, sessionId, tmuxId, sessionKey } = pictureTarget(request);
      // ⚠ THE SESSION, NOT THE HOST'S FILES: whoever may type into it may put a picture there, and nobody else.
      const access = await services.access.session(session, params.hostId, sessionKey, ROUTE_LEVELS["POST /terminal/:hostId/sessions/picture"]!.need);
      server?.timeout(request, PICTURE_REQUEST_SECONDS);
      const { path, width, height, bytes, type } = await services.sessionPictures.take(access.homeScope, params.hostId, request);
      return audit(services, request, session, "terminal.picture",
        () => ({ path, width, height, bytes: bytes.byteLength }),
        () => ({ type: "host", id: params.hostId, metadata: { backend, sessionId, tmuxId, type, bytes: bytes.byteLength, ...sharedVia(access) } }));
    }, {
      parse: "none",
      detail: {
        tags: ["terminal"],
        summary: "Store a picture on a session's host",
        description: "The body is the picture: PNG, JPEG or WebP, at most 10 MiB and 100 million pixels, judged by its bytes. "
          + "The query names the session (`backend`, `sessionId` or `tmuxId`). Needs what typing into the session needs. "
          + "Answers `{ path, width, height, bytes }`; `path` is absolute on the host. The file is removed after 7 days.",
      },
    })
    .post("/terminal/:hostId/history", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      await hostAccess(services, session, params.hostId, "POST /terminal/:hostId/history");
      return services.terminalMux.history(session, params.hostId, dto(MuxHistoryDto, body));
    })
    .get("/hosts/:hostId/mcp-keys", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "GET /hosts/:hostId/mcp-keys", { ownGuard: assertMayReadFleetSetup });
      return services.hostMcpKeys.list(access.homeScope, params.hostId);
    })
    .post("/hosts/:hostId/mcp-keys", async ({ request, params, body, set }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "POST /hosts/:hostId/mcp-keys", { ownGuard: assertCanManageFleet });
      set.status = 201;
      return audit(services, request, session, "mcp.key.create", () =>
        services.hostMcpKeys.mint(access.homeScope, params.hostId, dto(CreateMcpKeyDto, body), userId(session)),
      (result) => ({ type: "mcp-key", id: result.id, label: result.label }));
    })
    .delete("/hosts/:hostId/mcp-keys/:id", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      const access = await hostAccess(services, session, params.hostId, "DELETE /hosts/:hostId/mcp-keys/:id", { ownGuard: assertCanManageFleet });
      return audit(services, request, session, "mcp.key.revoke", () =>
        services.hostMcpKeys.revoke(access.homeScope, params.hostId, params.id),
      (result) => ({ type: "mcp-key", id: result.id, label: result.label }));
    })
    .get("/account/mcp-tokens/policy", async ({ request }) => {
      const session = await sessionFor(services, request);
      return { ceiling: mcpCeilingFor(session), tiers: MCP_TIERS, expiryDays: MCP_TOKEN_EXPIRY_DAYS };
    })
    .get("/account/mcp-tokens", async ({ request }) => {
      const session = await sessionFor(services, request);
      return services.userMcpKeys.list(resolveScopeId(session), userId(session));
    })
    .post("/account/mcp-tokens", async ({ request, body, set }) => {
      // A token for the MCP surface is the person's own credential: no API key makes one.
      const session = await services.auth.requireInteractiveSession(request);
      set.status = 201;
      return audit(services, request, session, "mcp.token.create", () =>
        services.userMcpKeys.mint(resolveScopeId(session), userId(session), dto(CreateMcpTokenDto, body)),
      (result) => ({ type: "mcp-token", id: result.id, label: result.label, metadata: { tier: result.tier } }));
    })
    .delete("/account/mcp-tokens/:id", async ({ request, params }) => {
      const session = await services.auth.requireInteractiveSession(request);
      return audit(services, request, session, "mcp.token.revoke", () =>
        services.userMcpKeys.revoke(resolveScopeId(session), userId(session), params.id),
      (result) => ({ type: "mcp-token", id: result.id, label: result.label, metadata: { tier: result.tier } }));
    })
    .all("/mcp", ({ request }) => services.mcp.handle(request), {
      // The MCP transport reads the original stream, including JSON requests.
      parse: "none",
      detail: { hide: true },
    });
};
