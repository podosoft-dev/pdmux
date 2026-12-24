import { HostIconDto } from "../../hosts/dto/host-icon.dto";
import { Transform, Type } from "class-transformer";
import { VM_ACTIONS, type VmAction } from "../vm-provider";
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from "class-validator";

const trim = ({ value }: { value: unknown }): unknown => typeof value === "string" ? value.trim() : value;
const blankToNull = ({ value }: { value: unknown }): unknown =>
  typeof value === "string" ? (value.trim() === "" ? null : value.trim()) : value;

/** A Proxmox node, storage, pool or tag name: letters, digits and `._-`. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
/** `user@realm!tokenid` — the id half of a Proxmox API token. */
const TOKEN_ID = /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+![A-Za-z0-9._-]+$/;
const HTTPS_URL = /^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?\/?$/;
/** Where a new machine reaches pdmux. Plain HTTP is allowed: it may be a private network. */
const ENROLL_URL = /^https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?(?:\/[A-Za-z0-9._~\/-]*)?$/;
/** A client-chosen key, so a retried create makes one machine. */
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,64}$/;

export class VmProviderDto {
  @IsIn(["proxmox"])
  kind!: "proxmox";

  /** Blank: named after the address's host. */
  @IsOptional() @ValidateIf((_o, value) => value !== null && value !== "") @IsString() @MaxLength(64) @Matches(NAME) @Transform(trim)
  name?: string | null;

  @IsString() @Matches(HTTPS_URL) @MaxLength(255) @Transform(trim)
  baseUrl!: string;

  @IsString() @Matches(TOKEN_ID) @MaxLength(128) @Transform(trim)
  tokenId!: string;

  @IsString() @IsNotEmpty() @MaxLength(512) @Transform(trim)
  tokenSecret!: string;

  @IsOptional() @ValidateIf((_o, value) => value !== null) @IsString() @MaxLength(16_384) @Transform(blankToNull)
  caCertificate: string | null = null;

  @IsOptional() @ValidateIf((_o, value) => value !== null) @IsString() @Matches(NAME) @Transform(blankToNull)
  defaultNode: string | null = null;

  @IsOptional() @ValidateIf((_o, value) => value !== null) @IsString() @Matches(NAME) @Transform(blankToNull)
  defaultTemplateNode: string | null = null;

  @IsOptional() @ValidateIf((_o, value) => value !== null) @Type(() => Number) @IsInt() @Min(100) @Max(999_999_999)
  defaultTemplateVmid: number | null = null;

  @IsOptional() @ValidateIf((_o, value) => value !== null) @IsString() @Matches(NAME) @Transform(blankToNull)
  defaultStorage: string | null = null;

  @IsOptional() @ValidateIf((_o, value) => value !== null) @IsString() @Matches(NAME) @Transform(blankToNull)
  defaultPool: string | null = null;

  // Every sizing field is optional: a missing one takes the platform's default (PROVIDER_DEFAULTS).
  @IsOptional() @Type(() => Number) @IsInt() @Min(100) @Max(999_999_999)
  vmidMin?: number;

  @IsOptional() @Type(() => Number) @IsInt() @Min(100) @Max(999_999_999)
  vmidMax?: number;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(128)
  defaultCores?: number;

  @IsOptional() @Type(() => Number) @IsInt() @Min(512) @Max(1_048_576)
  defaultMemoryMb?: number;

  @IsOptional() @Type(() => Number) @IsInt() @Min(8) @Max(65_536)
  defaultDiskGb?: number;

  @IsOptional() @IsBoolean()
  fullClone?: boolean;

  @IsOptional() @ValidateIf((_o, value) => value !== null) @IsString() @Matches(NAME) @Transform(blankToNull)
  sleepRequiresTag: string | null = null;

  @IsOptional() @ValidateIf((_o, value) => value !== null) @IsString() @Matches(NAME) @Transform(blankToNull)
  backupBeforeSleep: string | null = null;

  @IsOptional() @ValidateIf((_o, value) => value !== null) @IsString() @Matches(ENROLL_URL) @MaxLength(255) @Transform(blankToNull)
  enrollUrl: string | null = null;
}

/** Every field optional; a missing or blank `tokenSecret` keeps the stored one, at the same address and with the same CA. */
export class UpdateVmProviderDto {
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(64) @Matches(NAME) @Transform(trim)
  name?: string;

  @IsOptional() @IsString() @Matches(HTTPS_URL) @MaxLength(255) @Transform(trim)
  baseUrl?: string;

  @IsOptional() @IsString() @Matches(TOKEN_ID) @MaxLength(128) @Transform(trim)
  tokenId?: string;

  @IsOptional() @IsString() @MaxLength(512) @Transform(trim)
  tokenSecret?: string;

  @IsOptional() @ValidateIf((_o, value) => value !== null) @IsString() @MaxLength(16_384) @Transform(blankToNull)
  caCertificate?: string | null;

  @IsOptional() @ValidateIf((_o, value) => value !== null) @IsString() @Matches(NAME) @Transform(blankToNull)
  defaultNode?: string | null;

  @IsOptional() @ValidateIf((_o, value) => value !== null) @IsString() @Matches(NAME) @Transform(blankToNull)
  defaultTemplateNode?: string | null;

  @IsOptional() @ValidateIf((_o, value) => value !== null) @Type(() => Number) @IsInt() @Min(100) @Max(999_999_999)
  defaultTemplateVmid?: number | null;

  @IsOptional() @ValidateIf((_o, value) => value !== null) @IsString() @Matches(NAME) @Transform(blankToNull)
  defaultStorage?: string | null;

  @IsOptional() @ValidateIf((_o, value) => value !== null) @IsString() @Matches(NAME) @Transform(blankToNull)
  defaultPool?: string | null;

  @IsOptional() @Type(() => Number) @IsInt() @Min(100) @Max(999_999_999)
  vmidMin?: number;

  @IsOptional() @Type(() => Number) @IsInt() @Min(100) @Max(999_999_999)
  vmidMax?: number;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(128)
  defaultCores?: number;

  @IsOptional() @Type(() => Number) @IsInt() @Min(512) @Max(1_048_576)
  defaultMemoryMb?: number;

  @IsOptional() @ValidateIf((_o, value) => value !== null) @Type(() => Number) @IsInt() @Min(8) @Max(65_536)
  defaultDiskGb?: number | null;

  @IsOptional() @IsBoolean()
  fullClone?: boolean;

  @IsOptional() @ValidateIf((_o, value) => value !== null) @IsString() @Matches(NAME) @Transform(blankToNull)
  sleepRequiresTag?: string | null;

  @IsOptional() @ValidateIf((_o, value) => value !== null) @IsString() @Matches(NAME) @Transform(blankToNull)
  backupBeforeSleep?: string | null;

  @IsOptional() @ValidateIf((_o, value) => value !== null) @IsString() @Matches(ENROLL_URL) @MaxLength(255) @Transform(blankToNull)
  enrollUrl?: string | null;

  /** The view's `settingsKey`: a signed-in administrator confirms the settings with this save. Of an API key it is not read. */
  @IsOptional() @IsString() @Matches(/^[0-9a-f]{64}$/)
  confirms?: string;
}

export class LinkHostVmDto {
  @IsString() @IsNotEmpty() @MaxLength(64)
  providerId!: string;

  @IsString() @Matches(NAME) @Transform(trim)
  node!: string;

  @Type(() => Number) @IsInt() @Min(100) @Max(999_999_999)
  vmid!: number;
}

export class PowerVmDto {
  @IsIn([...VM_ACTIONS])
  action!: VmAction;
}

/** A machine to create from a template, and the host it becomes. Sizes fall back to the provider's defaults. */
export class CreateVmDto extends HostIconDto {
  @IsString() @IsNotEmpty() @MaxLength(64)
  providerId!: string;

  /** The host's label, as `POST /hosts` takes it; the machine's name is derived from it. */
  @Transform(trim) @IsString() @Length(1, 64) @Matches(/\S/, { message: "label must contain a non-whitespace character" })
  label!: string;

  @IsOptional() @ValidateIf((_o, value) => value !== null) @IsString() @Matches(NAME) @Transform(blankToNull)
  templateNode: string | null = null;

  @IsOptional() @ValidateIf((_o, value) => value !== null) @Type(() => Number) @IsInt() @Min(100) @Max(999_999_999)
  templateVmid: number | null = null;

  @IsOptional() @ValidateIf((_o, value) => value !== null) @Type(() => Number) @IsInt() @Min(1) @Max(128)
  cores: number | null = null;

  @IsOptional() @ValidateIf((_o, value) => value !== null) @Type(() => Number) @IsInt() @Min(512) @Max(1_048_576)
  memoryMb: number | null = null;

  @IsOptional() @ValidateIf((_o, value) => value !== null) @Type(() => Number) @IsInt() @Min(8) @Max(65_536)
  diskGb: number | null = null;

  /** The new host's tags. Without spaces, which a host's own form allows: a workflow finds hosts by tag and takes none with one. */
  @IsOptional() @IsArray() @ArrayMaxSize(32) @IsString({ each: true }) @MaxLength(32, { each: true })
  @Matches(/^\S+$/, { each: true, message: "each tag must be 1 to 32 characters without spaces" })
  tags?: string[] | null;

  @IsString() @Matches(IDEMPOTENCY_KEY)
  idempotencyKey!: string;
}

/** The machine's name, typed again: deleting it destroys its disks. */
export class DeleteVmDto {
  @IsString() @IsNotEmpty() @MaxLength(128)
  confirmName!: string;
}
