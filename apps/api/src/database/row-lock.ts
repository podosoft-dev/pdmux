import type { EntityManager } from "typeorm";

/** What a find of `manager`'s transaction needs to hold the row to its end. SQLite has one writer, and no such lock; nothing without a manager. */
export function rowLock(manager: EntityManager | undefined): { lock?: { mode: "pessimistic_write" } } {
  return manager?.connection.options.type === "postgres" ? { lock: { mode: "pessimistic_write" } } : {};
}
