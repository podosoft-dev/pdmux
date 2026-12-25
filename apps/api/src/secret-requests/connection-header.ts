import { connectionAddressCheck, HTTP_CONNECTION_LIMITS, sameAddress, SECRET_HEADER_FORMATS, secretHeaderValue, serviceAt, type SecretHeaderFormat } from "@pdmux/core";
import type { EntityManager } from "typeorm";
import { z } from "zod";

import { AppException } from "../common/app-exception";
import type { HttpConnectionsService, HttpConnectionView } from "../http-connections/http-connections.service";
import type { SecretRequest } from "./secret-request.entity";
import { secretValueInvalid, type AskedPlace, type PlaceNow, type SecretAsk, type SecretRequestPlace, type WrittenPlace } from "./secret-request-place";

const FIELD = "value";

const asked = z.strictObject({ header: z.string().min(1).max(HTTP_CONNECTION_LIMITS.headerName), format: z.enum(SECRET_HEADER_FORMATS).optional() });
const stored = z.object({ header: z.string(), format: z.enum(SECRET_HEADER_FORMATS) });

const hasHeader = (connection: HttpConnectionView, header: string): boolean => connection.headerNames.some((name) => name.toLowerCase() === header.toLowerCase());

/** One header of an HTTP connection, sent with every request over it. */
export class ConnectionHeaderPlace implements SecretRequestPlace {
  readonly kind = "http-connection-header";

  constructor(private readonly connections: Pick<HttpConnectionsService, "find" | "assertTakesHeader" | "storeHeader">) {}

  async ask(organizationId: string, { target, settings }: SecretAsk): Promise<AskedPlace> {
    const parsed = asked.safeParse(settings);
    if (!target || !parsed.success) {
      throw new AppException("VALIDATION_ERROR", `http-connection-header takes target, the connection's name, and settings with header and format (${SECRET_HEADER_FORMATS.join(" or ")}) and nothing else. The value is entered by the person, never sent here`, 400);
    }
    const connection = await this.connections.find(organizationId, { name: target });
    if (!connection) throw new AppException("CONNECTION_NOT_FOUND", "Connection not found", 404);
    const { header } = parsed.data;
    const service = serviceAt(connection.baseUrl);
    // ⚠ OF THESE TWO IT IS KNOWN THAT A TOKEN HAS NO OTHER PLACE, and a server may repeat in an answer what it finds in another header.
    if (service && header.toLowerCase() !== "authorization") {
      throw new AppException("SECRET_HEADER_REFUSED", `This connection goes to ${service}, which takes a secret in the Authorization header alone; it may repeat any other header in its answers. Ask for Authorization`, 400);
    }
    this.connections.assertTakesHeader(connection, header);
    return {
      slot: `${connection.id}:${header.toLowerCase()}`,
      target: { type: "http-connection", id: connection.id, name: connection.name },
      address: connection.baseUrl,
      addressCheck: connectionAddressCheck(connection.kind, connection.deployment, connection.baseUrl),
      replaces: hasHeader(connection, header),
      settings: { header, format: parsed.data.format ?? formatFor(connection, header) },
    };
  }

  async look(request: SecretRequest, within?: EntityManager): Promise<PlaceNow> {
    const { header, format } = stored.parse(request.settings);
    const connection = request.targetId ? await this.connections.find(request.organizationId, { id: request.targetId }, within) : null;
    const fields = [{ name: FIELD, maxLength: HTTP_CONNECTION_LIMITS.headerValue }];
    if (!connection) return { state: "target-gone", addressCheck: "unknown", replaces: false, fields, detail: { kind: this.kind, header, format, connection: null } };
    const { kind, deployment, methods, internal } = connection;
    const address = request.address ?? "";
    return {
      state: sameAddress(connection.baseUrl, address) ? "waiting" : "address-changed",
      addressCheck: connectionAddressCheck(kind, deployment, address),
      replaces: hasHeader(connection, header),
      fields,
      detail: { kind: this.kind, header, format, connection: { kind, deployment, methods, internal } },
    };
  }

  async take(request: SecretRequest, values: Readonly<Record<string, string>>): Promise<(manager: EntityManager) => Promise<WrittenPlace>> {
    const { header, format } = stored.parse(request.settings);
    const read = secretHeaderValue(values[FIELD] ?? "", format, HTTP_CONNECTION_LIMITS.headerValue);
    if (!read.ok) throw secretValueInvalid(FIELD, read.problem);
    return (manager) => this.connections.storeHeader(manager, { organizationId: request.organizationId, id: request.targetId ?? "", baseUrl: request.address ?? "" }, header, read.value);
  }
}

/** GitHub takes a token as `Bearer`. Of anything else the AI has to say what the person will paste. */
function formatFor(connection: HttpConnectionView, header: string): SecretHeaderFormat {
  if (connection.kind === "github" && header.toLowerCase() === "authorization") return "bearer";
  throw new AppException("VALIDATION_ERROR", "Say in settings.format how the value is sent: bearer (the person pastes a token and the server writes Bearer in front) or raw (the person pastes the whole header value)", 400);
}
