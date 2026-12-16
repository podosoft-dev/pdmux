import { DESKTOP } from "../desktop/desktop.module";
import { refuseUnstorableInput } from "../common/refuse-unstorable-input";
import { approvalReaderOf } from "../workflows/approval-access";
import { inlineSafe, mimeOf } from "@pdmux/core";
import { FS_CAPS, FS_CHUNK_BYTES, FS_RESOLVE_CAPS } from "@pdmux/protocol";
import { AppException } from "@podosoft/podokit-contracts";
import { requireFileAccess } from "../auth/key-surface";
import { Elysia, t } from "elysia";
import { controlBody, createTransferBody, decisionBody, manifestBody, transferChunkBody } from "../file-transfers/http-schema";
import type { TransferOwner } from "../file-transfers/file-transfers.service";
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
import { hostViewForBrowser, readerTierOf, readsHostPaths } from "../hosts/host-view";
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
import { PDMUX, type PdmuxServices } from "./pdmux.services";
import { AiProgramDto } from "../ai-programs/dto/ai-program.dto";
import { HttpConnectionDto } from "../http-connections/dto/http-connection.dto";
import { fleetEventResponse } from "./fleet-events";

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

function transferOwner(session: AuthSession, hostId: string): TransferOwner {
  return { userId: userId(session), organizationId: resolveScopeId(session), hostId };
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
  session: AuthSession,
  hostId: string,
  path: string,
  inline: boolean,
  temp: boolean,
): Promise<Response> {
  return (async () => {
    const scope = resolveScopeId(session);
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
  hostId: string,
  path: string,
): Promise<Awaited<ReturnType<PdmuxServices["agentFiles"]["put"]>>> {
  const clean = requireFilePath(path);
  const scope = resolveScopeId(session);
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
  });
  return last;
}

export const pdmuxHttpPlugin: AppPlugin = (context) => {
  const services = context.services.resolve(PDMUX);
  const desktop = context.services.tryResolve(DESKTOP);
  return new Elysia({ name: "pdmux.http" })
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
        auth: services.auth, hosts: services.hosts, events: services.hostEvents, shutdown: context.shutdown,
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
    // The scope's HTTP connections: everyone reads them (the workflow editor offers them),
    // changing them is the fleet's administrators'. Header values go in and never come out.
    .get("/http-connections", async ({ request }) => {
      const session = await sessionFor(services, request);
      return { connections: await services.httpConnections.list(resolveScopeId(session)) };
    })
    .post("/http-connections", async ({ request, body, set }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      set.status = 201;
      return audit(services, request, session, "http-connection.create", () =>
        services.httpConnections.create(resolveScopeId(session), dto(HttpConnectionDto, body)),
      (result) => ({ type: "http-connection", id: result.id, label: result.name, metadata: { origin: result.origin, internal: result.internal, headerCount: result.headerNames.length } }));
    })
    .put("/http-connections/:id", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      return audit(services, request, session, "http-connection.update", () =>
        services.httpConnections.update(resolveScopeId(session), params.id, dto(HttpConnectionDto, body)),
      (result) => ({ type: "http-connection", id: result.id, label: result.name, metadata: { origin: result.origin, internal: result.internal, headerCount: result.headerNames.length } }));
    })
    .delete("/http-connections/:id", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      return audit(services, request, session, "http-connection.delete", () =>
        services.httpConnections.remove(resolveScopeId(session), params.id),
      (result) => ({ type: "http-connection", id: result.id, label: result.name }));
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
    .get("/hosts", async ({ request }) => {
      const session = await sessionFor(services, request);
      const hostPaths = readsHostPaths(readerTierOf(session));
      const hosts = (await services.hosts.list(resolveScopeId(session))).map((view) => hostViewForBrowser(view, { hostPaths }));
      return desktop ? desktop.views(session, hosts) : hosts;
    })
    .get("/hosts/:hostId", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      return hostViewForBrowser(await services.hosts.getView(resolveScopeId(session), params.hostId), { hostPaths: readsHostPaths(readerTierOf(session)) });
    })
    .post("/hosts", async ({ request, body, set }) => {
      const session = await sessionFor(services, request);
      assertCanOperateFleet(session);
      const input = dto(CreateHostDto, body);
      set.status = 201;
      return audit(services, request, session, "host.create", () =>
        services.hosts.createWithEnrollment(resolveScopeId(session), input, userId(session)),
      (result) => ({
        type: "host",
        id: result.id,
        label: result.label,
        metadata: {
          enrollmentIssued: Boolean(result.enrollment),
          enrollmentId: result.enrollment?.id ?? null,
        },
      }));
    })
    .patch("/hosts/:hostId", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      assertCanOperateFleet(session);
      return audit(services, request, session, "host.update", () =>
        services.hosts.update(resolveScopeId(session), params.hostId, dto(UpdateHostDto, body)),
      (result) => ({ type: "host", id: result.id, label: result.label }));
    })
    .delete("/hosts/:hostId", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      return audit(services, request, session, "host.delete", () =>
        services.hosts.remove(resolveScopeId(session), params.hostId),
      (result) => ({ type: "host", id: result.id, label: result.label }));
    })
    .put("/hosts/:hostId/enabled", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      const input = dto(SetEnabledDto, body);
      return audit(services, request, session, "host.enable", () =>
        services.hosts.setEnabled(resolveScopeId(session), params.hostId, input.enabled),
      (result) => ({ type: "host", id: result.id, label: result.label }));
    })
    .post("/hosts/:hostId/move", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      const input = dto(MoveHostDto, body);
      return audit(services, request, session, "host.move", () =>
        services.hosts.move(resolveScopeId(session), params.hostId, input.targetEmail),
      (result) => ({
        type: "host",
        id: result.id,
        label: result.label,
        metadata: { targetEmail: input.targetEmail },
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
      return services.hostServices.list(resolveScopeId(session), params.hostId);
    })
    .post("/hosts/:hostId/services", async ({ request, params, body, set }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      set.status = 201;
      return audit(services, request, session, "host.service.create", () =>
        services.hostServices.create(resolveScopeId(session), params.hostId, dto(CreateHostServiceDto, body)),
      (result) => ({ type: "host-service", id: result.id, label: result.label }));
    })
    .put("/hosts/:hostId/services/reorder", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      const input = dto(ReorderHostServicesDto, body);
      return audit(services, request, session, "host.service.reorder", () =>
        services.hostServices.reorder(resolveScopeId(session), params.hostId, input.ids),
      (result) => ({ type: "host-service", metadata: { order: result.map((service) => service.id) } }));
    })
    .patch("/hosts/:hostId/services/:id", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      return audit(services, request, session, "host.service.update", () =>
        services.hostServices.update(resolveScopeId(session), params.hostId, params.id, dto(UpdateHostServiceDto, body)),
      (result) => ({ type: "host-service", id: result.id, label: result.label }));
    })
    .delete("/hosts/:hostId/services/:id", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      return audit(services, request, session, "host.service.delete", () =>
        services.hostServices.remove(resolveScopeId(session), params.hostId, params.id),
      (result) => ({ type: "host-service", id: result.id, label: result.label }));
    })
    .get("/hosts/:hostId/exposures", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      return services.cloudflare.listForHost(resolveScopeId(session), params.hostId);
    })
    .post("/hosts/:hostId/services/:id/exposures", async ({ request, params, body, set }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      set.status = 201;
      const input = dto(CreateServiceExposureDto, body);
      return audit(
        services,
        request,
        session,
        "host.service.exposure.create",
        () => services.cloudflare.createExposure(resolveScopeId(session), params.hostId, params.id, input),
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
      assertCanManageFleet(session);
      const input = dto(UpdateServiceExposureDto, body);
      return audit(
        services,
        request,
        session,
        "host.service.exposure.update",
        () => services.cloudflare.updateExposure(
          resolveScopeId(session),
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
      assertCanManageFleet(session);
      return audit(
        services,
        request,
        session,
        "host.service.exposure.delete",
        () => services.cloudflare.removeExposure(
          resolveScopeId(session),
          params.hostId,
          params.id,
          params.exposureId,
        ),
        (result) => ({ type: "service-exposure", id: result.id, label: result.hostname }),
      );
    })
    .get("/hosts/:hostId/git-roots", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      return services.hostGitRoots.list(resolveScopeId(session), params.hostId);
    })
    .post("/hosts/:hostId/git-roots", async ({ request, params, body, set }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      set.status = 201;
      return audit(services, request, session, "host.gitroot.create", () =>
        services.hostGitRoots.create(resolveScopeId(session), params.hostId, dto(CreateHostGitRootDto, body)),
      (result) => ({ type: "host-git-root", id: result.id, label: result.path }));
    })
    .patch("/hosts/:hostId/git-roots/:id", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      return audit(services, request, session, "host.gitroot.update", () =>
        services.hostGitRoots.update(resolveScopeId(session), params.hostId, params.id, dto(UpdateHostGitRootDto, body)),
      (result) => ({ type: "host-git-root", id: result.id, label: result.path }));
    })
    .delete("/hosts/:hostId/git-roots/:id", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      return audit(services, request, session, "host.gitroot.delete", () =>
        services.hostGitRoots.remove(resolveScopeId(session), params.hostId, params.id),
      (result) => ({ type: "host-git-root", id: result.id, label: result.path }));
    })
    .get("/hosts/:hostId/repos", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      return services.git.listRepos(resolveScopeId(session), params.hostId);
    })
    .get("/hosts/:hostId/repos/:repoId", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      return services.git.graph(resolveScopeId(session), params.hostId, params.repoId);
    })
    .get("/hosts/:hostId/repos/:repoId/working-diff", async ({ request, params }) => {
      const session = await contentSessionFor(services, request);
      return services.git.workingDiff(resolveScopeId(session), params.hostId, params.repoId);
    })
    .get("/hosts/:hostId/repos/:repoId/commits/:sha/detail", async ({ request, params }) => {
      const session = await contentSessionFor(services, request);
      return services.git.commitDetail(resolveScopeId(session), params.hostId, params.repoId, params.sha);
    })
    .get("/hosts/:hostId/repos/:repoId/commits/:sha/tree", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      return services.git.commitTree(resolveScopeId(session), params.hostId, params.repoId, params.sha);
    })
    .get("/hosts/:hostId/repos/:repoId/commits/:sha/blob", async ({ request, params, query }) => {
      const session = await contentSessionFor(services, request);
      return services.git.commitBlob(
        resolveScopeId(session),
        params.hostId,
        params.repoId,
        params.sha,
        stringValue(query.path),
      );
    })
    .get("/hosts/:hostId/metrics", async ({ request, params, query }) => {
      const session = await sessionFor(services, request);
      const scope = resolveScopeId(session);
      const host = await services.hosts.get(scope, params.hostId);
      const settings = await services.fleetSettings.resolve(scope);
      const requested = Number.parseInt(stringValue(query.window, "3600"), 10);
      const windowSec = Math.min(7 * 24 * 60 * 60, Math.max(settings.metricStepSec, Number.isFinite(requested) ? requested : 3600));
      const series = await services.metrics.series(host.id, { windowSec, stepSec: settings.metricStepSec });
      return { hostId: host.id, ...series, latest: await services.metrics.latest(host.id) };
    })
    .post("/hosts/:hostId/collect", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      const what = record(body).what;
      if (what !== "heartbeat" && what !== "repos" && what !== "remote") {
        throw new AppException("VALIDATION_ERROR", "Invalid collection target", 400);
      }
      const host = await services.hosts.get(resolveScopeId(session), params.hostId);
      if (!services.agentRegistry.isConnected(host.id)) {
        throw new AppException("HOST_OFFLINE", "No agent is connected to this host", 409);
      }
      const ackFrames = what === "repos" ? await services.agentAck.ackAllRepos(host.id) : 0;
      services.agentRegistry.sendToHost(host.id, { type: "collect", what });
      const result = { hostId: host.id, what, ackFrames };
      await services.audit.recordRequest("agent.collect", request, session, {
        type: "host",
        id: host.id,
        metadata: { what },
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
      assertCanOperateFleet(session);
      const input = dto(CreateAgentEnrollmentDto, body);
      set.status = 201;
      return audit(services, request, session, "agent.enrollment.create", () =>
        services.agentEnrollments.create(
          resolveScopeId(session),
          params.hostId,
          userId(session),
          input.tokenExpiresInDays ?? null,
        ),
      (result) => ({
        type: "agent-enrollment",
        id: result.id,
        metadata: { hostId: result.hostId, expiresAt: result.expiresAt },
      }));
    })
    .get("/hosts/:hostId/enrollments/current", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      assertMayReadFleetSetup(session);
      return services.agentEnrollments.current(resolveScopeId(session), params.hostId);
    })
    .delete("/hosts/:hostId/enrollments/:id", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      return audit(services, request, session, "agent.enrollment.revoke", () =>
        services.agentEnrollments.revoke(resolveScopeId(session), params.hostId, params.id),
      (result) => ({ type: "agent-enrollment", id: result.id }));
    })
    .get("/hosts/:hostId/tokens", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      assertMayReadFleetSetup(session);
      return services.agentTokens.list(resolveScopeId(session), params.hostId);
    })
    .post("/hosts/:hostId/tokens", async ({ request, params, body, set }) => {
      const session = await sessionFor(services, request);
      assertCanOperateFleet(session);
      const input = dto(CreateAgentTokenDto, body);
      set.status = 201;
      return audit(services, request, session, "agent.token.create", () =>
        services.agentTokens.mint(resolveScopeId(session), params.hostId, input.name, input.expiresInDays ?? null),
      (result) => ({ type: "agent-token", id: result.id, label: result.name }));
    })
    .post("/hosts/:hostId/tokens/:id/rotate", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      return audit(services, request, session, "agent.token.rotate", () =>
        services.agentTokens.rotate(resolveScopeId(session), params.hostId, params.id),
      (result) => ({ type: "agent-token", id: result.id, label: result.name }));
    })
    .delete("/hosts/:hostId/tokens/:id", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      return audit(services, request, session, "agent.token.revoke", () =>
        services.agentTokens.revoke(resolveScopeId(session), params.hostId, params.id),
      (result) => ({ type: "agent-token", id: result.id, label: result.name }));
    })
    .post("/hosts/:hostId/agent/update", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      assertCanOperateFleet(session);
      const input = dto(UpdateAgentDto, body);
      return audit(services, request, session, "agent.update", () =>
        services.agentUpdates.updateHost(resolveScopeId(session), params.hostId, {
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
      return services.fileTransfers.list(transferOwner(session, params.hostId));
    })
    .post("/hosts/:hostId/file-transfers", async ({ request, params, body }) => {
      const session = await fileSessionFor(services, request);
      return audit(services, request, session, "host.files.transfer.create",
        () => services.fileTransfers.create(transferOwner(session, params.hostId), body),
        (result) => ({ type: "host", id: params.hostId, metadata: { transferId: result.id, direction: result.direction } }));
    }, { body: createTransferBody })
    .get("/hosts/:hostId/file-transfers/:id", async ({ request, params }) => {
      const session = await fileSessionFor(services, request);
      return { ...await services.fileTransfers.get(transferOwner(session, params.hostId), params.id) };
    })
    .delete("/hosts/:hostId/file-transfers/:id", async ({ request, params, server }) => {
      const session = await fileSessionFor(services, request);
      // Removal waits for the host's transfer lock, which a commit can hold for minutes.
      server?.timeout(request, 0);
      return audit(services, request, session, "host.files.transfer.remove",
        () => services.fileTransfers.remove(transferOwner(session, params.hostId), params.id),
        () => ({ type: "host", id: params.hostId, metadata: { transferId: params.id } }));
    })
    .get("/hosts/:hostId/file-transfers/:id/entries", async ({ request, params }) => {
      const session = await fileSessionFor(services, request);
      return services.fileTransfers.entries(transferOwner(session, params.hostId), params.id);
    })
    .post("/hosts/:hostId/file-transfers/:id/manifest", async ({ request, params, body }) => {
      const session = await fileSessionFor(services, request);
      return { ...await services.fileTransfers.manifest(transferOwner(session, params.hostId), params.id, body.entries) };
    }, { body: manifestBody })
    .post("/hosts/:hostId/file-transfers/:id/control", async ({ request, params, body }) => {
      const session = await fileSessionFor(services, request);
      return audit(services, request, session, "host.files.transfer.control",
        () => services.fileTransfers.control(transferOwner(session, params.hostId), params.id, body.action),
        (result) => ({ type: "host", id: params.hostId, metadata: { transferId: result.id, action: body.action } }));
    }, { body: controlBody })
    .post("/hosts/:hostId/file-transfers/:id/entries/:entryId/reconcile", async ({ request, params, server }) => {
      const session = await fileSessionFor(services, request);
      server?.timeout(request, 0);
      return { ...await services.fileTransfers.reconcile(transferOwner(session, params.hostId), params.id, params.entryId) };
    })
    .post("/hosts/:hostId/file-transfers/:id/entries/:entryId/decision", async ({ request, params, body, server }) => {
      const session = await fileSessionFor(services, request);
      server?.timeout(request, 0);
      return { ...await services.fileTransfers.decide(transferOwner(session, params.hostId), params.id, params.entryId, body.action) };
    }, { body: decisionBody })
    .put("/hosts/:hostId/file-transfers/:id/entries/:entryId/chunk", async ({ request, params, server }) => {
      const session = await fileSessionFor(services, request);
      server?.timeout(request, 60);
      const owner = transferOwner(session, params.hostId);
      await services.fileTransfers.get(owner, params.id);
      const bytes = await transferChunkBody(request);
      server?.timeout(request, 0);
      return { ...await services.fileTransfers.chunk(owner, params.id, params.entryId,
        Number(request.headers.get("x-transfer-offset") ?? "NaN"), request.headers.get("x-transfer-sha256") ?? "", bytes) };
    }, { parse: "none" })
    .post("/hosts/:hostId/file-transfers/:id/entries/:entryId/commit", async ({ request, params, server }) => {
      const session = await fileSessionFor(services, request);
      server?.timeout(request, 0);
      return audit(services, request, session, "host.files.transfer.commit",
        () => services.fileTransfers.commit(transferOwner(session, params.hostId), params.id, params.entryId),
        (result) => ({ type: "host", id: params.hostId, metadata: { transferId: params.id, entryId: result.id } }));
    })
    .get("/hosts/:hostId/file-transfers/:id/download", async ({ request, params }) => {
      const session = await fileSessionFor(services, request);
      return services.fileTransfers.download(transferOwner(session, params.hostId), params.id, request);
    })
    .get("/hosts/:hostId/files", async ({ request, params, query }) => {
      const session = await fileSessionFor(services, request);
      return services.agentFiles.list(resolveScopeId(session), params.hostId, assertFilePath(stringValue(query.path)));
    })
    .get("/hosts/:hostId/files/content", async ({ request, params, query }) => {
      const session = await fileSessionFor(services, request);
      return services.agentFiles.read(resolveScopeId(session), params.hostId, requireFilePath(stringValue(query.path)), fileRoot(query.root));
    })
    .get("/hosts/:hostId/files/resolve", async ({ request, params }) => {
      const session = await fileSessionFor(services, request);
      const { sessionRef, paths } = resolveQuery(new URL(request.url).searchParams);
      return { entries: await services.agentFiles.resolve(resolveScopeId(session), params.hostId, sessionRef, paths) };
    })
    .get("/hosts/:hostId/files/download", async ({ request, params, query }) => {
      const session = await fileSessionFor(services, request);
      return fileDownload(services, request, session, params.hostId, stringValue(query.path), query.inline === "1", fileRoot(query.root));
    })
    .post("/hosts/:hostId/files/upload", async ({ request, params, query }) => {
      const session = await sessionFor(services, request);
      return fileUpload(services, request, session, params.hostId, stringValue(query.path));
    }, { parse: "none" })
    .delete("/hosts/:hostId/files", async ({ request, params, query }) => {
      const session = await sessionFor(services, request);
      const path = requireFilePath(stringValue(query.path));
      const result = await services.agentFiles.remove(
        resolveScopeId(session),
        params.hostId,
        path,
        query.recursive === "1",
      );
      await services.audit.recordRequest("host.files.delete", request, session, {
        type: "host",
        id: params.hostId,
        label: path,
        metadata: { recursive: query.recursive === "1" },
      });
      return result;
    })
    .get("/prefs", async ({ request }) => {
      const session = await sessionFor(services, request);
      return services.prefs.read(userId(session));
    })
    .post("/prefs/layouts", async ({ request, body }) => {
      const session = await sessionFor(services, request);
      const input = dto(CreateLayoutDto, body);
      return services.prefs.createLayout(userId(session), input.label, input.payload, layoutWriter(request));
    })
    .put("/prefs/layouts/:name", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      const input = dto(PutLayoutDto, body);
      return services.prefs.saveScreenLayout(userId(session), params.name, input.payload, input.isDefault, layoutWriter(request), input.baseRevision);
    })
    .patch("/prefs/layouts/:name", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      const input = dto(UpdateLayoutDto, body);
      return services.prefs.renameLayout(userId(session), params.name, input.label, layoutWriter(request));
    })
    .delete("/prefs/layouts/:name", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      return services.prefs.removeLayout(userId(session), params.name, layoutWriter(request));
    })
    .put("/prefs/hosts/:hostId", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      const input = dto(PutHostPrefDto, body);
      return services.prefs.putHostPref(userId(session), resolveScopeId(session), params.hostId, input.widgets);
    })
    .post("/terminal/:hostId/copy-mode", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      return services.terminalMux.copyMode(session, params.hostId, dto(MuxCopyModeDto, body));
    })
    .post("/terminal/:hostId/sessions/rename", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      const input = dto(MuxRenameDto, body);
      return audit(services, request, session, "terminal.rename",
        () => services.terminalMux.rename(session, params.hostId, input),
        () => ({ type: "host", id: params.hostId, metadata: { backend: input.backend, sessionId: input.sessionId, tmuxId: input.tmuxId, name: input.name } }));
    })
    .post("/terminal/:hostId/sessions/terminate", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      const input = dto(MuxSessionDto, body);
      return audit(services, request, session, "terminal.terminate",
        () => services.terminalMux.terminate(session, params.hostId, input),
        () => ({ type: "host", id: params.hostId, metadata: { backend: input.backend, sessionId: input.sessionId, tmuxId: input.tmuxId } }));
    })
    .post("/terminal/:hostId/history", async ({ request, params, body }) => {
      const session = await sessionFor(services, request);
      return services.terminalMux.history(session, params.hostId, dto(MuxHistoryDto, body));
    })
    .get("/hosts/:hostId/mcp-keys", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      assertMayReadFleetSetup(session);
      return services.hostMcpKeys.list(resolveScopeId(session), params.hostId);
    })
    .post("/hosts/:hostId/mcp-keys", async ({ request, params, body, set }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      set.status = 201;
      return audit(services, request, session, "mcp.key.create", () =>
        services.hostMcpKeys.mint(resolveScopeId(session), params.hostId, dto(CreateMcpKeyDto, body), userId(session)),
      (result) => ({ type: "mcp-key", id: result.id, label: result.label }));
    })
    .delete("/hosts/:hostId/mcp-keys/:id", async ({ request, params }) => {
      const session = await sessionFor(services, request);
      assertCanManageFleet(session);
      return audit(services, request, session, "mcp.key.revoke", () =>
        services.hostMcpKeys.revoke(resolveScopeId(session), params.hostId, params.id),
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
