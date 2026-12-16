import type { Memberships } from "../../auth/memberships";
import type { ServiceKey } from "../../core/services";

/**
 * The key alone: the desktop app has no organizations, so nothing registers the service and whoever
 * asks for it finds none. The server's file would bring the organization plugin into the app.
 */
export const MEMBERSHIPS = Symbol("memberships") as ServiceKey<Memberships>;
