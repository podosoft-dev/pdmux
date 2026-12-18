/**
 * Team sharing: the shapes the API and the web app agree on when a person opens one of their own
 * resources (a host, one terminal session, a workflow) to a team they belong to.
 *
 * NOT PART OF THE AGENT CONTRACT. An agent never sees a share, so these schemas are exported from
 * `@pdmux/protocol/shares` and not from the package root: the root is what `schema/protocol.schema.json`
 * (the file the Go agent embeds) is generated from, and a share there would be a field the agent has to
 * carry for nothing.
 *
 * A share does not move the resource. It stays in its one scope (`homeScope`, always the owner's
 * `personal:<userId>`), and the share is a grant on top of it.
 */
import { z } from 'zod';

/** What a share opens a host or a terminal session for. Viewing is the default. */
export const HOST_SHARE_LEVELS = ['view', 'operate'] as const;
/** What a share opens a workflow for. Editing it stays with its owner. */
export const WORKFLOW_SHARE_LEVELS = ['view', 'run'] as const;

export const shareLevelSchema = z.enum(['view', 'operate', 'run']);
export const shareResourceTypeSchema = z.enum(['host', 'session', 'workflow']);

/** The highest of each kind wins when a person reaches a resource through two teams. */
export const SHARE_LEVEL_RANK: Readonly<Record<ShareLevel, number>> = { view: 1, operate: 2, run: 2 };

/** A native session's own id. tmux ids change when the machine restarts, so a tmux session is shared through its host only. */
const sessionKeySchema = z.string().min(1).max(128);
const idSchema = z.string().min(1).max(128);

const hostTarget = z.object({ resourceType: z.literal('host'), hostId: z.guid() });
const sessionTarget = z.object({ resourceType: z.literal('session'), hostId: z.guid(), sessionKey: sessionKeySchema });
const workflowTarget = z.object({ resourceType: z.literal('workflow'), workflowId: z.guid() });

/**
 * Operate gives a person the machine's shell, so saving a host or a session share at operate needs
 * `confirmOperate: true`: the web app sends it after the person confirmed. Other levels ignore it.
 */
const confirmOperateSchema = z.boolean().optional();

/** Opening a resource to a team. A host or a session takes view or operate, a workflow view or run. */
export const createShareInputSchema = z.discriminatedUnion('resourceType', [
	hostTarget.extend({ teamId: idSchema, level: z.enum(HOST_SHARE_LEVELS).default('view'), confirmOperate: confirmOperateSchema }),
	sessionTarget.extend({ teamId: idSchema, level: z.enum(HOST_SHARE_LEVELS).default('view'), confirmOperate: confirmOperateSchema }),
	workflowTarget.extend({ teamId: idSchema, level: z.enum(WORKFLOW_SHARE_LEVELS).default('view'), confirmOperate: confirmOperateSchema }),
]);

/** Changing the level of a share. Whether the level fits the resource is checked against the share it changes. */
export const updateShareInputSchema = z.object({ level: shareLevelSchema, confirmOperate: confirmOperateSchema });

/** One share as the API returns it. */
export const shareRecordSchema = z.object({
	id: z.guid(),
	resourceType: shareResourceTypeSchema,
	hostId: z.guid().nullable(),
	sessionKey: sessionKeySchema.nullable(),
	workflowId: z.guid().nullable(),
	homeScope: z.string().max(128),
	teamId: idSchema,
	level: shareLevelSchema,
	grantedBy: idSchema,
	createdAt: z.string(),
});

/**
 * Where an entry of a host, terminal or workflow list comes from, with team sharing on: the caller's
 * personal scope, the active organization, or a team share.
 */
export const listOriginSchema = z.enum(['personal', 'organization', 'team']);

/** A team a list entry is shared through (`share`) or shared with (`sharedWith`), at its level. */
export const listShareSchema = z.object({ teamId: idSchema, teamName: z.string(), level: shareLevelSchema });

/**
 * The one field (`sharing`) an entry of `GET /hosts` or `GET /workflows` carries with team sharing on, for
 * a person's web session. `share` only on a team entry; `sharedWith` only on the caller's own, when shared.
 * With the switch off, and for a key, the phone app or the desktop's sync list, the field is absent,
 * exactly as before. Nested so it cannot collide with a field a client already has on the entry.
 */
export const listSharingSchema = z.object({
	origin: listOriginSchema,
	share: listShareSchema.optional(),
	sharedWith: z.array(listShareSchema).optional(),
});

/** One native terminal session shared on its own (not its whole host) to a team the caller is in. */
export const sharedSessionSchema = z.object({
	hostId: z.guid(),
	hostLabel: z.string(),
	sessionKey: sessionKeySchema,
	/** The session's name in the host's last reported session list; absent when the host does not list it (gone, or not heard from). */
	name: z.string().min(1).max(128).optional(),
	origin: z.literal('team'),
	share: listShareSchema,
});

export type ShareLevel = z.infer<typeof shareLevelSchema>;
export type ListOrigin = z.infer<typeof listOriginSchema>;
export type ListShare = z.infer<typeof listShareSchema>;
export type ListSharing = z.infer<typeof listSharingSchema>;
export type SharedSession = z.infer<typeof sharedSessionSchema>;
export type ShareResourceType = z.infer<typeof shareResourceTypeSchema>;
export type CreateShareInput = z.infer<typeof createShareInputSchema>;
export type UpdateShareInput = z.infer<typeof updateShareInputSchema>;
export type ShareRecord = z.infer<typeof shareRecordSchema>;

/** Whether a level is one a resource of this type can be shared at. */
export function levelFitsResource(resourceType: ShareResourceType, level: ShareLevel): boolean {
	const levels: readonly ShareLevel[] = resourceType === 'workflow' ? WORKFLOW_SHARE_LEVELS : HOST_SHARE_LEVELS;
	return levels.includes(level);
}
