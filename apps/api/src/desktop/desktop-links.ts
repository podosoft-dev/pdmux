import { In, IsNull, type Repository } from "typeorm";
import { desktopLinkRevoked } from "../agents/agent-disconnect.service";
import type { AuthSession } from "../auth/auth.service";
import { AppException } from "../common/app-exception";
import { assertCanManageFleet, isAdmin, resolveScopeId } from "../fleet/session-scope";
import type { Host } from "../hosts/host.entity";
import type { DesktopLinkPolicy } from "../hosts/hosts.service";
import { ProductLogger } from "../logging/product-logger";
import type { DesktopLink, DesktopLinkBlock } from "./desktop-link.entity";
import type { DesktopRecord } from "./desktop-record.entity";
import type { DesktopService } from "./desktop.service";

/**
 * Whether the user who made a link still exists and may still manage the fleet in its scope.
 *
 * ⚠ NOT WHETHER THEIR SIGN-IN SESSION IS ALIVE. Sessions expire after about a week without use,
 * and the link is for a computer left on while the app is closed, for weeks if need be. Bound to
 * the session, it would drop off on day eight with nobody able to bring it back remotely.
 */
export type LinkHolderAllowed = (userId: string, scopeId: string) => Promise<boolean>;

/** What a host view says about a desktop-shared row's link. */
export type DesktopLinkState = "none" | "ready" | "blocked";

/** A read of one Better Auth row (`adapter.findOne`), so the check can be tested without auth. */
export type AuthRowReader = (model: "user" | "member", where: { field: string; value: string }[]) => Promise<Record<string, unknown> | null>;

/** The rule `assertCanManageFleet` applies to a session, applied to a stored user and scope. */
export function fleetManagerCheck(find: AuthRowReader): LinkHolderAllowed {
  return async (userId, scopeId) => {
    const user = await find("user", [{ field: "id", value: userId }]);
    if (!user || user.banned === true) return false;
    if (scopeId.startsWith("personal:")) return scopeId === `personal:${userId}`;
    if (!await find("member", [{ field: "organizationId", value: scopeId }, { field: "userId", value: userId }])) return false;
    const role = user.role;
    return isAdmin({ user: { id: userId, role: typeof role === "string" || Array.isArray(role) ? role as string | string[] : null } });
  };
}

export interface DesktopLinkRequest { deviceId: string; key: string }

/**
 * The server link: an agent token that lets a computer's own agent connect to the host row its
 * desktop shares, so the computer stays reachable while the desktop app is closed.
 *
 * Only the desktop that shares a row may link it, as the user who shared it. A link ends when the
 * desktop asks (`DELETE /desktop/link`, also at its sign-out), when a newer link replaces it (also one
 * made in another workspace: a computer keeps one link, of the workspace its app is in), when
 * the row is deleted, when the user who made it is removed or loses access to the fleet, and when a
 * fleet manager blocks the row from the web (`PUT /hosts/:hostId/desktop-link`). Every ending closes
 * the link agent with 4005 and answers its reconnects with `410 DESKTOP_LINK_REVOKED`, the one
 * refusal on which it removes itself.
 */
export class DesktopLinks implements DesktopLinkPolicy {
  private readonly logger = new ProductLogger(DesktopLinks.name);

  constructor(
    private readonly desktop: DesktopService,
    private readonly records: Repository<DesktopRecord>,
    private readonly links: Repository<DesktopLink>,
    private readonly blocks: Repository<DesktopLinkBlock>,
    private readonly holderAllowed: LinkHolderAllowed,
  ) {}

  private get pdmux() { return this.desktop.pdmux; }

  async mint(session: AuthSession, request: DesktopLinkRequest): Promise<{ hostId: string; token: string }> {
    assertCanManageFleet(session);
    const binding = await this.ownBinding(session, request);
    const hostId = binding.hostId!;
    if (await this.blocks.exists({ where: { hostId } })) throw new AppException("DESKTOP_LINK_BLOCKED", "This computer was cut off from the server; a fleet manager can allow it again", 403);
    await this.revokeHost(hostId);
    await this.revoke(session, request);
    // The configuration a link agent receives is built from these rows (see `mirrorChildren`).
    if (binding.value) await this.desktop.mirrorChildren(resolveScopeId(session), hostId, binding.value);
    const minted = await this.pdmux.agentTokens.issueLink(hostId, "desktop link");
    await this.links.save(this.links.create({
      tokenHash: minted.tokenHash, tokenId: minted.id, hostId, scopeId: resolveScopeId(session), userId: session.user.id,
      deviceId: request.deviceId, recordKey: request.key, revokedAt: null,
    }));
    return { hostId, token: minted.token };
  }

  /**
   * Idempotent, and works after the row is gone: the link is found by who asked for it.
   *
   * ⚠ IN EVERY WORKSPACE, NOT ONLY THE ONE THE SESSION IS IN. The server can move a sign-in to another
   * workspace by itself, and the app asks only afterwards, in the new one: the link of the old one was
   * then never found again and stayed listed there. It is the same person's, of the same computer.
   */
  async revoke(session: AuthSession, request: DesktopLinkRequest): Promise<void> {
    const rows = await this.links.find({ where: { userId: session.user.id, deviceId: request.deviceId, recordKey: request.key, revokedAt: IsNull() } });
    for (const row of rows) await this.end(row, "the desktop removed or replaced it");
  }

  /** Ends every live link of a row: a newer link, or the row being deleted. */
  async revokeHost(hostId: string): Promise<void> {
    for (const row of await this.links.find({ where: { hostId, revokedAt: IsNull() } })) await this.end(row, "it was replaced or its host removed");
  }

  /** Ends the links whose user was removed or lost access. Their agents are closed at once. */
  async sweep(): Promise<number> {
    let ended = 0;
    for (const row of await this.links.find({ where: { revokedAt: IsNull() } })) {
      if (await this.holderAllowed(row.userId, row.scopeId)) continue;
      await this.end(row, "its user lost access"); ended += 1;
    }
    return ended;
  }

  /**
   * A fleet manager allows or cuts off a shared row's link from the web. Cutting off ends the live
   * link and refuses new ones until allowed again, so the desktop cannot simply make another.
   */
  async setAllowed(session: AuthSession, hostId: string, allowed: boolean): Promise<void> {
    assertCanManageFleet(session);
    const scopeId = resolveScopeId(session);
    await this.pdmux.hosts.get(scopeId, hostId);
    if (!await this.isShared(hostId)) throw new AppException("HOST_NOT_FOUND", "Host not found", 404);
    if (allowed) { await this.blocks.delete({ hostId }); return; }
    if (!await this.blocks.exists({ where: { hostId } })) await this.blocks.save(this.blocks.create({ hostId, scopeId, userId: session.user.id }));
    for (const row of await this.links.find({ where: { hostId, revokedAt: IsNull() } })) await this.end(row, "a fleet manager cut it off");
  }

  /** The row is gone: its links end and its block goes with it. */
  async removeHost(hostId: string): Promise<void> {
    await this.revokeHost(hostId);
    await this.blocks.delete({ hostId });
  }

  /** `blocked`, `ready` (a live link token exists) or `none`, for each shared row asked about. */
  async states(hostIds: readonly string[]): Promise<Map<string, DesktopLinkState>> {
    const states = new Map<string, DesktopLinkState>();
    if (hostIds.length === 0) return states;
    for (const row of await this.links.find({ where: { hostId: In([...hostIds]), revokedAt: IsNull() } })) states.set(row.hostId, "ready");
    for (const row of await this.blocks.find({ where: { hostId: In([...hostIds]) } })) states.set(row.hostId, "blocked");
    return states;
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
    if (!await this.holderAllowed(link.userId, link.scopeId)) { await this.end(link, "its user lost access"); throw desktopLinkRevoked(); }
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
