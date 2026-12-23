import type { AgentCredentialAbility } from "@pdmux/protocol";
import type { EntityManager } from "typeorm";
import type { CredentialRows } from "./credential-rows";
import { HostCredential, HostCredentialStateRow } from "./host-credential.entity";

/** The agent's answers to a file it never wrote: the place is a person's file, or none it writes to. */
const NOT_WRITTEN = new Set(["CREDENTIAL_FILE_EXISTS", "CREDENTIAL_PATH_REFUSED"]);

/**
 * Whether it is known that the host has nothing of a credential. ⚠ A FILE IT REFUSED BY NAME IS NEVER NAMED AGAIN: the
 * agent notes only what it wrote, so waiting for its word on the removal would wait for good.
 */
export function notHeld({ kind, state, code, tries, appliedRevision, unknownRevision }: HostCredentialStateRow): boolean {
  if (appliedRevision !== null || unknownRevision !== null) return false;
  return tries === 0 || (kind === "file" && state === "failed" && code !== null && NOT_WRITTEN.has(code));
}

/**
 * A row that is there only because the host named the id: this server never sent it and does not want it there. ⚠ A HOST CAN
 * NAME WHAT IT LIKES, so these are only what it named last, and nobody else's limit or trail grows with them.
 */
export function onlyNamed({ wanted, tries, appliedRevision, unknownRevision }: HostCredentialStateRow): boolean {
  return !wanted && tries === 0 && appliedRevision === null && unknownRevision !== null;
}

/** The names, by id, of what a host was sent and has not confirmed giving up. */
export async function heldNames(manager: EntityManager, hostId: string): Promise<Map<string, string>> {
  const rows = await manager.find(HostCredentialStateRow, { where: { hostId } });
  return new Map(rows.filter((row) => !notHeld(row)).map(({ credentialId, credentialName }) => [credentialId, credentialName]));
}

/** The names alone, in order: what would stay on the machine if the host were gone now. */
export async function credentialsLeftOn(manager: EntityManager, hostId: string): Promise<string[]> {
  return [...(await heldNames(manager, hostId)).values()].sort();
}

/** The host has a value that this server never gave it, so it is sent nothing until a person says so. */
export const HELD_UNKNOWN = "CREDENTIAL_HELD_UNKNOWN";

/** Whether something of this host stops its deliveries. */
export const isStopped = (rows: Iterable<HostCredentialStateRow>): boolean => [...rows].some(({ unknownRevision }) => unknownRevision !== null);

/** `revisions` with one more, the newest last. ⚠ A FORGOTTEN ONE ONLY ASKS A PERSON ONCE TOO OFTEN, so there is a limit. */
export function withSent(revisions: string, revision: string): string {
  return [...sentOf(revisions).filter((one) => one !== revision), revision].slice(-SENT_KEPT).join(" ");
}
const SENT_KEPT = 32;
const sentOf = (revisions: string): string[] => revisions.split(" ").filter((one) => one !== "");

/** A host that was away while a value was replaced has the one before, or one whose answer was lost: both were given by this server. */
const gave = (row: HostCredentialStateRow, revision: string): boolean =>
  revision === row.wantedRevision || revision === row.appliedRevision || sentOf(row.sentRevisions).includes(revision);

/**
 * Compares what a host says it has, before it is sent anything on a connection, with what this server gave it, and notes
 * in its rows what this server knows nothing of. What an earlier connection named alone and this one does not is dropped.
 * Says whether rows came or went; read `rows` again afterwards.
 *
 * ⚠ ONLY THE ROWS OF THIS VERY HOST COUNT. One that the scope has but never gave this host is as unknown as any other: a
 * copy of the database from before it was assigned looks like that. Its name is told only where it is of the host's own scope.
 *
 * ⚠ `held` ABSENT IS NO REASON TO STOP: the agent lost its list of files or was registered anew, and says so because it
 * cannot tell, not because of anything about this server.
 */
export async function compareHeld(manager: EntityManager, store: CredentialRows, { hostId, organizationId }: { hostId: string; organizationId: string }, rows: ReadonlyMap<string, HostCredentialStateRow>, held: AgentCredentialAbility["held"]): Promise<boolean> {
  if (held === undefined) return false;
  let moved = false;
  const has = new Map(held.map(({ id, revision }) => [id.toLowerCase(), revision.toLowerCase()]));
  for (const [credentialId, revision] of has) {
    const row = rows.get(credentialId);
    if (row) {
      if (!gave(row, revision)) await store.set(row, { unknownRevision: revision });
      else if (row.unknownRevision === null) await store.set(row, { appliedRevision: revision });
      continue;
    }
    const known = await manager.findOne(HostCredential, { where: { id: credentialId, organizationId }, select: { id: true, name: true, kind: true, target: true } });
    await store.add({
      hostId, credentialId, unknownRevision: revision,
      credentialName: known?.name ?? `unknown-${credentialId.slice(0, 8)}`, kind: known?.kind ?? "", target: known?.target ?? "",
    });
    moved = true;
  }
  for (const row of rows.values()) {
    if (has.has(row.credentialId)) continue;
    if (onlyNamed(row)) {
      await store.drop(row);
      moved = true;
      continue;
    }
    // ⚠ A VARIABLE IS MISSING AFTER EVERY RESTART OF AN AGENT, A FILE IS NOT: this one the host does not have, so it is not
    // applied. The list that follows gives it back; a stopped host gets none, and its row must not say that it is there.
    if (row.kind === "file" && row.wanted) await store.set(row, { appliedRevision: null, ...(row.state === "applied" ? { state: "waiting", code: null } : {}) });
    // Nothing else says what became of one whose kind is not known. Of a file taken away this would be no proof (C6-10).
    if (row.kind !== "" || row.unknownRevision !== null) continue;
    await store.drop(row);
    store.record(row, { state: "withdrawn", code: null });
    moved = true;
  }
  return moved;
}
