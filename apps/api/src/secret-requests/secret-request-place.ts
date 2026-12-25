import type { NewWebhook, SecretAddressCheck, SecretRequestChoices, SecretRequestDetail, SecretRequestField, SecretRequestKind, SecretValueProblem } from "@pdmux/core";
import type { EntityManager } from "typeorm";

import { AppException } from "../common/app-exception";
import type { KeyPermission, PermissionRefusal } from "../key-permissions/key-permissions.service";
import type { SecretRequest } from "./secret-request.entity";

/**
 * What one kind of secret request is about: the interface a further kind fills in.
 *
 * To add one: its name in `SECRET_REQUEST_KINDS` and its detail in `SecretRequestDetail` (`@pdmux/core`), a class of this
 * interface, a place in the list of `secret-requests-server.ts`, and its line in `SECRET_REQUEST_ASKS` (`@pdmux/mcp`). The
 * table, the routes and the arguments of the tools stay as they are. Who may ask and answer, the time, the limits, the
 * audit log and that a request takes one value are the service's (`secret-requests.service.ts`).
 */
export interface SecretRequestPlace {
  readonly kind: SecretRequestKind;
  /**
   * Refuses (403) a PERSON who may not manage what this kind is about, beyond the fleet, which the service judged. Asked
   * at every step, the storing included. ⚠ Read now, never from a cache. What the key has to hold is `needs`.
   */
  assertMay?(person: { userId: string; organizationId: string }): Promise<void>;
  /**
   * The extra permission the KEY has to hold beyond the admin tier, and how one without it is refused. Asked when the key
   * asks, whenever somebody looks, and again right before the value is written: without it the request is `key-unusable`.
   */
  readonly needs?: NeededPermission;
  /** Reads what the AI asked for, finds the target and says where the value would go. Changes nothing. */
  ask(organizationId: string, asked: SecretAsk): Promise<AskedPlace>;
  /**
   * The place as it is now. ⚠ `address-changed` whenever the value would go anywhere but to `request.address`. ⚠ ALL THAT THE
   * PAGE SHOWS OF IT IS IN THE ANSWER: the service holds it against what the person was shown.
   *
   * With `within`, the transaction that is about to write: it reads through that manager and holds the target's row to the
   * end. A kind with `holding` is asked inside its turn instead, without one.
   */
  look(request: SecretRequest, within?: EntityManager): Promise<PlaceNow>;
  /**
   * Judges the values (`secretValueInvalid`), before the transaction, and answers what writes them within it.
   * ⚠ THE WRITER HOLDS THE TARGET'S ROW AND JUDGES THE ADDRESS AGAIN: it may have changed since `look`. ⚠ It reads through
   * the manager only: SQLite has one connection. A kind with `holding` judges in `take` instead, inside its turn.
   */
  take(request: SecretRequest, values: Readonly<Record<string, string>>): Promise<(manager: EntityManager) => Promise<WrittenPlace>>;
  /** What the person picks the other values from, once they entered the one named `from`. Stores nothing. */
  readonly choices?: { from: string; of(value: string): Promise<SecretRequestChoices> };
  /** Runs `take` and the whole transaction of the store while nothing else changes what the value is for. For a kind whose rows a lock of the process guards. */
  holding?<T>(request: SecretRequest, work: () => Promise<T>): Promise<T>;
}

export interface NeededPermission {
  permission: KeyPermission;
  refusal: PermissionRefusal;
}

export interface SecretAsk {
  /** The name of what the value is for. */
  target?: string;
  /** What else the kind needs. ⚠ From the AI, unchecked, and never quoted in a refusal: it may have put a secret there. */
  settings: Readonly<Record<string, unknown>>;
}

export interface AskedPlace {
  /** The place's own name: another request for it takes the place of this one. Up to 256 characters. */
  slot: string;
  target: { type: string; id: string | null; name: string };
  address: string | null;
  addressCheck: SecretAddressCheck;
  /** Whether a value is there already. */
  replaces: boolean;
  /** What `look` and `take` need later. ⚠ Nothing secret. */
  settings: Record<string, unknown>;
}

export type PlaceState = "waiting" | "address-changed" | "target-gone";

export interface PlaceNow {
  state: PlaceState;
  addressCheck: SecretAddressCheck;
  replaces: boolean;
  fields: SecretRequestField[];
  detail: SecretRequestDetail;
}

/** What was written, or why nothing was. */
export type WrittenPlace = StoredPlace | { state: Exclude<PlaceState, "waiting"> };

export interface StoredPlace {
  state: "stored";
  replaced: boolean;
  /** What the value made, when the request had no target of its own yet. */
  targetId?: string;
  /** What else the audit log says. ⚠ Nothing secret. */
  about?: Record<string, unknown>;
  /** ⚠ SECRET, AND ANSWERED TO THE PERSON ONCE: never kept, logged or audited. */
  webhook?: NewWebhook;
  /** Called once everything is committed, before the audit row. */
  after?: () => void;
}

/** ⚠ Names the field and what is wrong with it, never the value or how long it is. */
export function secretValueInvalid(field: string, problem: SecretValueProblem): AppException {
  return new AppException("SECRET_VALUE_INVALID", "This value cannot be stored; see details.problem", 400, { field, problem });
}
