import { connectionTarget, HTTP_CONNECTION_LIMITS, httpConnectionProblems, sameAddress, type ConnectionTarget, type HttpConnectionInput, type HttpConnectionKind, type JiraDeployment } from "@pdmux/core";
import { decryptSecret, encryptSecret } from "@podosoft/podokit-auth";
import { IsNull, type EntityManager, type Repository } from "typeorm";
import { apiKeyOfSession } from "../auth/api-key-policy";
import { AppException } from "../common/app-exception";
import { isDesktopRuntime } from "../desktop/local-auth";
import { isAdmin, type ScopedSession } from "../fleet/session-scope";
import { rowLock } from "../database/row-lock";
import type { HttpConnectionDto } from "./dto/http-connection.dto";
import { HttpConnection } from "./http-connection.entity";

/**
 * A connection as every screen and API answer shows it.
 *
 * ⚠ HEADER NAMES, NEVER VALUES. A value goes in once, on a create or an edit, and only
 * a tracker or workflow request reads it back, on its way to the connection.
 */
export interface HttpConnectionView {
  id: string;
  name: string;
  baseUrl: string;
  origin: string;
  methods: string[];
  headerNames: string[];
  internal: boolean;
  kind: HttpConnectionKind;
  deployment: JiraDeployment | null;
  siteUrl: string | null;
  createdAt: string;
  updatedAt: string;
}

/** What an `http.request` step needs of its connection, secrets included. */
export interface ResolvedConnection {
  id: string;
  name: string;
  target: ConnectionTarget;
  methods: string[];
  headers: Record<string, string>;
  /** Which API key entered a header's value (`enteredByOf`). ⚠ FOR `sendOver` ALONE: no answer, log or step has it. */
  enteredBy?: ReadonlyMap<string, string>;
  internal: boolean;
  kind: HttpConnectionKind;
  deployment: JiraDeployment | null;
  siteUrl: string | null;
}

function inputOf(dto: HttpConnectionDto): HttpConnectionInput {
  return {
    name: dto.name,
    baseUrl: dto.baseUrl,
    methods: dto.methods,
    headers: (dto.headers ?? []).map((header) => ({ name: header.name, ...(header.value !== undefined ? { value: header.value } : {}) })),
    internal: dto.internal === true,
    kind: (dto.kind ?? "http") as HttpConnectionKind,
    deployment: (dto.deployment ?? null) as JiraDeployment | null,
    siteUrl: dto.siteUrl ? dto.siteUrl : null,
  };
}

/**
 * A replacement as the update applies it. ⚠ A REQUEST WITHOUT `kind` KEEPS THE STORED ONE,
 * with its deployment and site, as a header listed without a value keeps its value. A client
 * written before connections had a kind sends the whole connection back without one, to change
 * a header, and would otherwise turn a tracker into a plain connection that no issue step can
 * use. MCP's `http_connection_update` keeps them the same way (`fleet-gateway.ts`).
 */
function updateInputOf(dto: HttpConnectionDto, row: HttpConnection): HttpConnectionInput {
  const input = inputOf(dto);
  if (dto.kind !== undefined) return input;
  const kind = kindOf(row);
  return {
    ...input,
    kind,
    deployment: dto.deployment !== undefined ? input.deployment : kind === "jira" ? deploymentOf(row) : null,
    siteUrl: dto.siteUrl !== undefined ? input.siteUrl : kind === "jira" ? row.siteUrl : null,
  };
}

/** A stored kind as the code knows it; anything else is read as a plain connection. */
function kindOf(row: HttpConnection): HttpConnectionKind {
  return row.kind === "github" || row.kind === "jira" ? row.kind : "http";
}

/** A checked site URL as it is stored: origin and path, no trailing slash. */
function siteUrlOf(value: string | null | undefined): string | null {
  const target = value ? connectionTarget(value) : null;
  return target ? `${target.origin}${target.basePath}` : null;
}

function deploymentOf(row: HttpConnection): JiraDeployment | null {
  return row.deployment === "cloud" || row.deployment === "datacenter" ? row.deployment : null;
}

function headersOf(secret: string | null): Record<string, string> {
  if (!secret) return {};
  const parsed: unknown = JSON.parse(decryptSecret(secret));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

/** Beside the headers in the encrypted text. No header has a colon in its name, and an older server reads only the texts. */
const ENTERED_BY = ":entered-by-key";

/**
 * Whose the stored values are: the id of the API key that entered one, by the header's name in small letters. ⚠ WITHOUT AN ENTRY A
 * PERSON'S: they did not choose it to find out another one, which a key's owner may (`hiderOf`).
 */
function enteredByOf(secret: string | null): Map<string, string> {
  if (!secret) return new Map();
  const parsed: unknown = JSON.parse(decryptSecret(secret));
  const marks: unknown = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>)[ENTERED_BY] : null;
  if (typeof marks !== "object" || marks === null || Array.isArray(marks)) return new Map();
  return new Map(Object.entries(marks).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

/** The text that is stored: the values by header, and which key entered them where one did. */
function headerSecretOf(headers: Readonly<Record<string, string>>, enteredBy: ReadonlyMap<string, string>): string | null {
  const names = Object.keys(headers);
  if (names.length === 0) return null;
  const marks = names.map((name) => name.toLowerCase()).flatMap((name) => { const by = enteredBy.get(name); return by === undefined ? [] : [[name, by]]; });
  return encryptSecret(JSON.stringify({ ...headers, ...(marks.length > 0 ? { [ENTERED_BY]: Object.fromEntries(marks) as unknown } : {}) }));
}

const UUID = /^[0-9a-f-]{36}$/i;

/** Who asks for a change: the session of a request, or null where only a key can ask (an MCP tool). */
export type ConnectionCaller = Pick<ScopedSession, "user" | "session" | "apiKey"> | null;

/** The API key that asks, or null for a person. One that is not known by its id is a key all the same. */
function keyOf(caller: ConnectionCaller): string | null {
  if (caller === null) return "";
  return caller.apiKey?.keyId ?? apiKeyOfSession(caller)?.id ?? null;
}

/**
 * Whether the caller may say what an internal connection reaches. A request over one starts from the
 * server, inside its network, so it is for whoever runs the server: a server administrator, signed in as
 * a person. In the desktop app the one person owns the server.
 */
export function mayUseInternal(caller: ConnectionCaller): boolean {
  if (isDesktopRuntime()) return true;
  return caller !== null && !caller.apiKey && apiKeyOfSession(caller) === null && isAdmin(caller);
}

function assertMayUseInternal(caller: ConnectionCaller): void {
  if (mayUseInternal(caller)) return;
  throw new AppException("CONNECTION_INTERNAL_ADMIN_ONLY", "Only a signed-in server administrator, not an API key, can make a connection internal or change the base URL or the site address of an internal one", 403);
}

/**
 * The named HTTP connections of a scope. Defining one is a fleet administrator's; any
 * member may list them (the workflow editor offers them) and a run whose owner may
 * operate the fleet may call one.
 */
export class HttpConnectionsService {
  constructor(private readonly connections: Repository<HttpConnection>) {}

  async list(organizationId: string): Promise<HttpConnectionView[]> {
    const rows = await this.connections.find({ where: { organizationId }, order: { name: "ASC" } });
    return rows.map((row) => this.view(row));
  }

  async create(organizationId: string, dto: HttpConnectionDto, caller: ConnectionCaller): Promise<HttpConnectionView> {
    const input = inputOf(dto);
    const target = this.checked(input, []);
    if (input.internal) assertMayUseInternal(caller);
    if (await this.connections.findOne({ where: { organizationId, name: input.name } })) {
      throw new AppException("CONNECTION_NAME_TAKEN", `A connection ${input.name} is already defined`, 409);
    }
    if ((await this.connections.count({ where: { organizationId } })) >= HTTP_CONNECTION_LIMITS.connections) {
      throw new AppException("CONNECTION_LIMIT", `A scope defines at most ${HTTP_CONNECTION_LIMITS.connections} connections`, 409);
    }
    const headers = Object.fromEntries(input.headers.map((header) => [header.name, header.value ?? ""]));
    const key = keyOf(caller);
    const enteredBy = new Map(key === null ? [] : input.headers.map(({ name }) => [name.toLowerCase(), key]));
    const saved = await this.connections.save(this.connections.create({
      organizationId,
      name: input.name,
      baseUrl: `${target.origin}${target.basePath}`,
      methods: [...input.methods],
      headerNames: input.headers.map((header) => header.name),
      headerSecret: headerSecretOf(headers, enteredBy),
      internal: input.internal,
      kind: input.kind ?? "http",
      deployment: input.deployment ?? null,
      siteUrl: siteUrlOf(input.siteUrl),
    }));
    return this.view(saved);
  }

  /**
   * Replaces a connection. Its headers are the ones the request lists; a header listed
   * without a value keeps the value saved under that name.
   *
   * ⚠ ONLY AT THE SAME ADDRESS (`sameAddress`), for a person as for a key. At another one every
   * header needs its value again: the values were entered for the address that was there then.
   *
   * ⚠ A KEY ENTERS NO VALUE BESIDE ANOTHER KEY'S. Those of two keys are not told apart in an answer as a key's and a person's are
   * (`hiderOf`). Its own it may change, and it may leave the other out or send all of them.
   *
   * What makes a connection reach another internal address is a server administrator's (`mayUseInternal`): the
   * base URL, and the site address, whose origin a Jira attachment may be fetched from (`issue-save.ts`). Any other
   * edit of an internal connection, taking its site address away and switching it off are not.
   */
  async update(organizationId: string, id: string, dto: HttpConnectionDto, caller: ConnectionCaller): Promise<HttpConnectionView> {
    const row = await this.get(organizationId, id);
    const input = updateInputOf(dto, row);
    const read = { baseUrl: row.baseUrl, headerSecret: row.headerSecret, internal: row.internal, siteUrl: row.siteUrl };
    const stays = sameAddress(read.baseUrl, input.baseUrl);
    const target = this.checked(input, stays ? row.headerNames : []);
    if (input.name !== row.name) {
      // The name is what workflows call it by; renaming one would strand them.
      throw new AppException("CONNECTION_NAME_IMMUTABLE", "A connection's name does not change; define a new one instead", 400);
    }
    const siteUrl = siteUrlOf(input.siteUrl);
    const siteStays = siteUrl === null || siteUrl === siteUrlOf(read.siteUrl);
    if (input.internal && !(read.internal && stays && siteStays)) assertMayUseInternal(caller);
    const saved = headersOf(read.headerSecret);
    const savedByLower = new Map(Object.entries(saved).map(([name, value]) => [name.toLowerCase(), value]));
    const headers = Object.fromEntries(input.headers.map((header) => [header.name, header.value ?? savedByLower.get(header.name.toLowerCase()) ?? ""]));
    const key = keyOf(caller);
    const enteredBefore = enteredByOf(read.headerSecret);
    const isEntered = new Set(input.headers.filter(({ value }) => value !== undefined).map(({ name }) => name.toLowerCase()));
    const enteredBy = new Map<string, string>();
    for (const name of input.headers.map((header) => header.name.toLowerCase())) {
      const by = isEntered.has(name) ? key : enteredBefore.get(name);
      if (typeof by === "string") enteredBy.set(name, by);
    }
    if (key !== null && isEntered.size > 0 && [...enteredBy.values()].some((by) => by !== key)) {
      throw new AppException("CONNECTION_HEADER_OTHER_KEY", "This connection keeps a header value that another API key entered, so this key cannot enter one beside it. Send the values of all headers again, leave the other key's header out, or have a person change it in Settings", 409);
    }
    // ⚠ WRITTEN ONLY OVER WHAT WAS READ. `save` writes the columns that differ, so two edits at the
    // same time could leave the address of one with the header values of the other, with its site address or its internal switch.
    const { affected } = await this.connections.update(
      { id: row.id, organizationId, baseUrl: read.baseUrl, internal: read.internal, siteUrl: read.siteUrl ?? IsNull(), headerSecret: read.headerSecret ?? IsNull() },
      {
        baseUrl: `${target.origin}${target.basePath}`,
        methods: [...input.methods],
        headerNames: input.headers.map((header) => header.name),
        headerSecret: headerSecretOf(headers, enteredBy),
        internal: input.internal,
        // A kind can change (a plain connection to the tracker it always pointed at): the
        // checks above held it to what the new kind asks.
        kind: input.kind ?? "http",
        deployment: input.deployment ?? null,
        siteUrl,
      },
    );
    if (!affected) throw new AppException("CONNECTION_CHANGED", "The connection was changed meanwhile; open it again", 409);
    return this.view(await this.get(organizationId, row.id));
  }

  /** One connection by its id or its name, or null. `within`: read in that transaction, which holds the row to its end. */
  async find(organizationId: string, by: { id: string } | { name: string }, within?: EntityManager): Promise<HttpConnectionView | null> {
    if ("id" in by && !UUID.test(by.id)) return null;
    const rows = within?.getRepository(HttpConnection) ?? this.connections;
    const row = await rows.findOne({ where: { ...by, organizationId }, ...rowLock(within) });
    return row ? this.view(row) : null;
  }

  /** Refuses a header the connection cannot have: a reserved or malformed name, or one more than it takes. */
  assertTakesHeader(connection: Pick<HttpConnectionView, "name" | "baseUrl" | "methods" | "headerNames" | "internal" | "kind" | "deployment" | "siteUrl">, header: string): void {
    const names = [...connection.headerNames.filter((name) => name.toLowerCase() !== header.toLowerCase()), header];
    this.checked({ ...connection, headers: names.map((name) => ({ name })) }, names);
  }

  /**
   * Writes one header a person entered for `asked.baseUrl`, and changes nothing else (`secret-requests/connection-header.ts`).
   * ⚠ WITHIN THE CALLER'S TRANSACTION, WITH THE ROW HELD AND ITS ADDRESS READ AGAIN: an `update` at the same time either comes
   * first, and the value is not written, or finds the headers changed and is refused.
   */
  async storeHeader(
    manager: EntityManager, asked: { organizationId: string; id: string; baseUrl: string }, header: string, value: string,
  ): Promise<{ state: "stored"; replaced: boolean } | { state: "target-gone" | "address-changed" }> {
    const rows = manager.getRepository(HttpConnection);
    const row = await rows.findOne({ where: { id: asked.id, organizationId: asked.organizationId }, ...rowLock(manager) });
    if (!row) return { state: "target-gone" };
    if (!sameAddress(row.baseUrl, asked.baseUrl)) return { state: "address-changed" };
    this.assertTakesHeader(this.view(row), header);
    const saved = headersOf(row.headerSecret);
    const kept = Object.entries(saved).filter(([name]) => name.toLowerCase() !== header.toLowerCase());
    // The other values stay whose they are. This one is a person's from now on.
    const enteredBy = enteredByOf(row.headerSecret);
    enteredBy.delete(header.toLowerCase());
    await rows.update({ id: row.id }, {
      headerNames: [...kept.map(([name]) => name), header],
      headerSecret: headerSecretOf(Object.fromEntries([...kept, [header, value]]), enteredBy),
    });
    return { state: "stored", replaced: kept.length < Object.keys(saved).length };
  }

  async remove(organizationId: string, id: string): Promise<{ id: string; name: string }> {
    const row = await this.get(organizationId, id);
    await this.connections.delete({ id: row.id });
    return { id: row.id, name: row.name };
  }

  /** The connection a step names, with its header values, or null when the scope has none by that name. */
  async resolve(organizationId: string, name: string): Promise<ResolvedConnection | null> {
    const row = await this.connections.findOne({ where: { organizationId, name } });
    if (!row) return null;
    return this.resolved(row);
  }

  async resolveById(organizationId: string, id: string): Promise<ResolvedConnection> {
    const connection = this.resolved(await this.get(organizationId, id));
    if (!connection) throw new AppException("CONNECTION_INVALID", "Invalid connection target", 400);
    return connection;
  }

  private resolved(row: HttpConnection): ResolvedConnection | null {
    const target = connectionTarget(row.baseUrl);
    if (!target) return null;
    return {
      id: row.id,
      name: row.name,
      target,
      methods: row.methods,
      headers: headersOf(row.headerSecret),
      enteredBy: enteredByOf(row.headerSecret),
      internal: row.internal,
      kind: kindOf(row),
      deployment: deploymentOf(row),
      siteUrl: row.siteUrl,
    };
  }

  private async get(organizationId: string, id: string): Promise<HttpConnection> {
    const row = UUID.test(id) ? await this.connections.findOne({ where: { id, organizationId } }) : null;
    if (!row) throw new AppException("CONNECTION_NOT_FOUND", "Connection not found", 404);
    return row;
  }

  private checked(input: HttpConnectionInput, saved: readonly string[]): ConnectionTarget {
    const problems = httpConnectionProblems(input, saved);
    const target = connectionTarget(input.baseUrl);
    if (problems.length > 0 || !target) throw new AppException("CONNECTION_INVALID", "The connection has problems; see details", 400, { problems });
    return target;
  }

  private view(row: HttpConnection): HttpConnectionView {
    const iso = (value: Date | undefined): string => (value instanceof Date ? value : new Date()).toISOString();
    return {
      id: row.id,
      name: row.name,
      baseUrl: row.baseUrl,
      origin: connectionTarget(row.baseUrl)?.origin ?? row.baseUrl,
      methods: row.methods,
      headerNames: row.headerNames,
      internal: row.internal,
      kind: kindOf(row),
      deployment: deploymentOf(row),
      siteUrl: row.siteUrl,
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
    };
  }
}
