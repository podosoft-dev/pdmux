import { In, IsNull, type Repository } from "typeorm";
import { desktopLinkRevoked } from "../agents/agent-disconnect.service";
import type { AuthSession } from "../auth/auth.service";
import { AppException } from "../common/app-exception";
import { assertCanManageFleet, resolveScopeId } from "../fleet/session-scope";
import type { Host } from "../hosts/host.entity";
import type { DesktopLinkPolicy } from "../hosts/hosts.service";
import { ProductLogger } from "../logging/product-logger";
import type { DesktopLink } from "./desktop-link.entity";
import type { DesktopRecord } from "./desktop-record.entity";
import type { DesktopService } from "./desktop.service";

/** Whether a Better Auth session still exists: a desktop that signed out deleted it. */
export type SessionAlive = (sessionId: string) => Promise<boolean>;

export interface DesktopLinkRequest { deviceId: string; key: string }

/**
 * The server link: an agent token that lets a computer's own agent connect to the host row its
 * desktop shares, so the computer stays reachable while the desktop app is closed.
 *
 * Only the desktop that shares a row may link it, as the user who shared it. A link ends when the
 * desktop asks (`DELETE /desktop/link`), when a newer link replaces it, when the sign-in that asked
 * for it ends, and when the row is deleted. Every ending closes the link agent with 4005 and answers
 * its reconnects with `410 DESKTOP_LINK_REVOKED`, the one refusal on which it removes itself.
 */
export class DesktopLinks implements DesktopLinkPolicy {
  private readonly logger = new ProductLogger(DesktopLinks.name);

  constructor(
    private readonly desktop: DesktopService,
    private readonly records: Repository<DesktopRecord>,
    private readonly links: Repository<DesktopLink>,
    private readonly sessionAlive: SessionAlive,
  ) {}

  private get pdmux() { return this.desktop.pdmux; }

  async mint(session: AuthSession, request: DesktopLinkRequest): Promise<{ hostId: string; token: string }> {
    assertCanManageFleet(session);
    const binding = await this.ownBinding(session, request);
    const hostId = binding.hostId!;
    const sessionId = session.session.id;
    if (typeof sessionId !== "string" || !sessionId) throw new AppException("DESKTOP_LINK_DENIED", "Sign in from the desktop app to link it", 403);
    await this.revokeHost(hostId);
    // The configuration a link agent receives is built from these rows (see `mirrorChildren`).
    if (binding.value) await this.desktop.mirrorChildren(resolveScopeId(session), hostId, binding.value);
    const minted = await this.pdmux.agentTokens.issueLink(hostId, "desktop link");
    await this.links.save(this.links.create({
      tokenHash: minted.tokenHash, tokenId: minted.id, hostId, scopeId: resolveScopeId(session), userId: session.user.id,
      deviceId: request.deviceId, recordKey: request.key, authSessionId: sessionId, revokedAt: null,
    }));
    return { hostId, token: minted.token };
  }

  /** Idempotent, and works after the row is gone: the link is found by who asked for it. */
  async revoke(session: AuthSession, request: DesktopLinkRequest): Promise<void> {
    const rows = await this.links.find({ where: { scopeId: resolveScopeId(session), userId: session.user.id, deviceId: request.deviceId, recordKey: request.key, revokedAt: IsNull() } });
    for (const row of rows) await this.end(row, "the desktop removed it");
  }

  /** Ends every live link of a row: a newer link, or the row being deleted. */
  async revokeHost(hostId: string): Promise<void> {
    for (const row of await this.links.find({ where: { hostId, revokedAt: IsNull() } })) await this.end(row, "it was replaced or its host removed");
  }

  /** Ends the links whose desktop sign-in is gone. Their agents are closed at once. */
  async sweep(): Promise<number> {
    let ended = 0;
    for (const row of await this.links.find({ where: { revokedAt: IsNull() } })) {
      if (await this.sessionAlive(row.authSessionId)) continue;
      await this.end(row, "the desktop signed out"); ended += 1;
    }
    return ended;
  }

  async admit(host: Host, tokenId: string): Promise<void> {
    const shared = await this.isShared(host.id);
    const link = await this.links.findOne({ where: { tokenId } });
    if (!shared) {
      // A link token is for a desktop-shared row only.
      if (link) throw new AppException("DESKTOP_OPERATION_DENIED", "This token belongs to a desktop link", 403);
      return;
    }
    // Same refusal as before the link existed: ordinary tokens never reach a shared row.
    if (!link || link.hostId !== host.id) throw new AppException("DESKTOP_OPERATION_DENIED", "Manage host credentials on its original backend", 403);
    if (link.revokedAt) throw desktopLinkRevoked();
    if (!await this.sessionAlive(link.authSessionId)) { await this.end(link, "the desktop signed out"); throw desktopLinkRevoked(); }
  }

  /** Asked only for a token the gateway already refused: any link with this hash was revoked. */
  async revoked(tokenHash: string): Promise<boolean> {
    return this.links.exists({ where: { tokenHash } });
  }

  async shared(ids: readonly string[]): Promise<ReadonlySet<string>> {
    const rows = await this.records.find({ where: { hostId: In([...ids]), kind: "host" } });
    return new Set(rows.filter(row => row.origin !== this.desktop.origin && row.hostId).map(row => row.hostId!));
  }

  private async isShared(hostId: string): Promise<boolean> { return (await this.shared([hostId])).has(hostId); }

  private async ownBinding(session: AuthSession, request: DesktopLinkRequest): Promise<DesktopRecord> {
    const binding = (await this.desktop.bindings(session)).find(row => row.kind === "host" && row.key === request.key);
    if (!binding?.hostId || !binding.value) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
    const ours = binding.origin === request.deviceId && binding.origin !== this.desktop.origin && binding.userId === session.user.id && request.key.startsWith(`host:${request.deviceId}:`);
    if (!ours) throw new AppException("DESKTOP_LINK_DENIED", "Only the desktop that shares this host can link it", 403);
    await this.pdmux.hosts.get(resolveScopeId(session), binding.hostId);
    return binding;
  }

  private async end(row: DesktopLink, why: string): Promise<void> {
    await this.links.update({ tokenHash: row.tokenHash, revokedAt: IsNull() }, { revokedAt: new Date() });
    // The token row may already be gone with its host; the close is then a no-op.
    await this.pdmux.agentTokens.revokeLink(row.tokenId);
    this.logger.log(`Ended desktop link host=${row.hostId}: ${why}`);
  }
}
