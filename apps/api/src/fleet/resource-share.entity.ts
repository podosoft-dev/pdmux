import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from "typeorm";
import type { ShareLevel, ShareResourceType } from "@pdmux/protocol/shares";

/**
 * One grant: a person opens a resource of their own personal scope to a team they are in.
 *
 * The resource does not move. `homeScope` is the scope it is filed under (`personal:<ownerId>`), and
 * the access decision (`fleet/access.ts`) reads a share only while the resource is still there: a host
 * moved to another scope ends its shares without a write here.
 *
 * Exactly one target per type: `hostId` for a host, `hostId` and `sessionKey` (a native session's own
 * id, a UUID) for one session, `workflowId` for a workflow. Deleting the host or the workflow deletes its shares
 * (foreign keys in the migration, `1797400300000-AddResourceShares.ts`).
 */
@Entity("resource_shares")
@Index("IDX_resource_shares_host_team", ["hostId", "teamId"], { unique: true, where: `"resourceType" = 'host'` })
@Index("IDX_resource_shares_session_team", ["hostId", "sessionKey", "teamId"], { unique: true, where: `"resourceType" = 'session'` })
@Index("IDX_resource_shares_workflow_team", ["workflowId", "teamId"], { unique: true, where: `"resourceType" = 'workflow'` })
@Index("IDX_resource_shares_team", ["teamId"])
export class ResourceShare {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Column({ type: "varchar", length: 16 })
  resourceType!: ShareResourceType;

  @Column({ type: "uuid", nullable: true })
  hostId!: string | null;

  @Column({ type: "varchar", length: 128, nullable: true })
  sessionKey!: string | null;

  @Column({ type: "uuid", nullable: true })
  workflowId!: string | null;

  @Column({ type: "varchar", length: 128 })
  homeScope!: string;

  /** Better Auth's `team.id`. */
  @Column({ type: "text" })
  teamId!: string;

  @Column({ type: "varchar", length: 16 })
  level!: ShareLevel;

  /** Better Auth's `user.id`: the owner, who alone may share a resource of their personal scope. */
  @Column({ type: "text" })
  grantedBy!: string;

  /**
   * PodoKit's `teamMember.id` of the owner's membership of `teamId` when they shared. A share counts only
   * while it is still the owner's membership (`fleet/team-member-ids.ts`): leaving and joining again makes a
   * new one. Null once that membership row is deleted (the migration's foreign key sets it).
   */
  @Column({ type: "text", nullable: true })
  ownerTeamMemberId!: string | null;

  @CreateDateColumn({ type: "timestamptz" })
  createdAt!: Date;
}
