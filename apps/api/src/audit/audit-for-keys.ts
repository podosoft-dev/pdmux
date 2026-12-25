import type { AuditLogPage, AuditLogQuery, AuditLogView, AuditService } from "./audit.service";

/**
 * The audit log as an API key reads it, over REST (`auth/key-limits.ts`) and MCP (`mcp/server-admin-tools.ts`): an
 * invitation without its id, and a stored credential without its name unless the key has `hosts:credentials`
 * (`namesCredentials`).
 *
 * ⚠ LEFT OUT WHERE IT IS READ, so older entries are covered too, and a person still sees all of it.
 */
export async function auditPageForKey(audit: Pick<AuditService, "list">, query: AuditLogQuery, namesCredentials: boolean): Promise<AuditLogPage> {
  // The label is what `target` filters by: finding an entry by a credential's name would confirm the name.
  const hides = !namesCredentials && Boolean(query.target);
  let page = await audit.list(query);
  for (;;) {
    const entries = hides ? page.entries.filter((entry) => entry.targetType !== CREDENTIAL) : page.entries;
    if (entries.length > 0 || page.nextCursor === null) {
      return { entries: entries.map((entry) => entryForKey(entry, namesCredentials)), nextCursor: page.nextCursor };
    }
    page = await audit.list({ ...query, cursor: page.nextCursor });
  }
}

const CREDENTIAL = "host-credential";

function entryForKey(entry: AuditLogView, namesCredentials: boolean): AuditLogView {
  if (entry.targetType === "invitation") return { ...entry, targetId: null };
  if (namesCredentials) return entry;
  const metadata = entry.metadata && withoutCredentialNames(entry.metadata);
  if (entry.targetType !== CREDENTIAL) return { ...entry, metadata };
  const { target: _target, ...rest } = metadata ?? {};
  return { ...entry, targetLabel: null, metadata: metadata && rest };
}

/**
 * What is kept under a name with "credential" in it, at any depth and whoever wrote the entry: a list of names becomes
 * their number, and what is kept about one credential loses its name. Today that is `credentials`, a list of
 * `{ change, hostId, name }` (a change of a host or of its tags) or of names (`host-credential.left`), and
 * `credentialsLeft`, a list of names (`host.prune`).
 */
function withoutCredentialNames(from: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(from).flatMap(([key, value]) => {
    if (!/credential/i.test(key)) return [[key, inside(value)]];
    // An id or a number names nothing.
    if (typeof value === "string") return /ids?$/i.test(key) ? [[key, value]] : [];
    if (Array.isArray(value)) return [[key, value.every(isRecord) ? value.map(nameless) : value.length]];
    return [[key, isRecord(value) ? nameless(value) : value]];
  }));
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function inside(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(inside);
  return isRecord(value) ? withoutCredentialNames(value) : value;
}

function nameless({ name: _name, label: _label, target: _target, ...rest }: Record<string, unknown>): Record<string, unknown> {
  return withoutCredentialNames(rest);
}
