import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from "typeorm";

/**
 * Where a workflow's `http.request` may go: a base URL, the methods allowed and the
 * headers sent with every request. `AddHttpConnections1792650000000`.
 *
 * ⚠ HEADER VALUES ARE ONE ENCRYPTED DOCUMENT AND ARE NEVER READ BACK. They are API keys;
 * the names are kept beside them in the clear so a screen can say which headers are set
 * without decrypting anything.
 */
@Entity("http_connections")
@Index("IDX_http_connections_organization_name", ["organizationId", "name"], { unique: true })
export class HttpConnection {
  @PrimaryGeneratedColumn("uuid")
  id!: string;

  @Column({ type: "varchar", length: 128 })
  organizationId!: string;

  /** What a workflow names the connection by (`http.request`'s `connection`). */
  @Column({ type: "varchar", length: 48 })
  name!: string;

  /** The origin and base path every request goes under, as `connectionTarget` normalised it. */
  @Column({ type: "varchar", length: 2048 })
  baseUrl!: string;

  @Column({ type: "jsonb" })
  methods!: string[];

  @Column({ type: "jsonb" })
  headerNames!: string[];

  /** `encryptSecret` of a JSON object of header name to value, with who entered them (`http-connections.service.ts`); null with no headers. */
  @Column({ type: "text", nullable: true })
  headerSecret!: string | null;

  /** May reach private and loopback addresses. */
  @Column({ type: "boolean", default: false })
  internal!: boolean;

  /** `http`, `github` or `jira`: whether the `issue.*` nodes may use it, and which API they speak. `AddHttpConnectionKind1792670000000`. */
  @Column({ type: "varchar", length: 16, default: "http" })
  kind!: string;

  /** Jira only: `cloud` or `datacenter`. */
  @Column({ type: "varchar", length: 16, nullable: true })
  deployment!: string | null;

  /** Jira only: the site a person opens, for issue links, when the base URL is not it. */
  @Column({ type: "varchar", length: 2048, nullable: true })
  siteUrl!: string | null;

  @CreateDateColumn({ type: "timestamptz" })
  createdAt!: Date;

  @UpdateDateColumn({ type: "timestamptz" })
  updatedAt!: Date;
}
