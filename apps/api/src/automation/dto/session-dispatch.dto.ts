import { DISPATCH_KEYS, DISPATCH_TEXT_MAX, LAUNCH_VALUE_PATTERN, type DispatchKey } from "@pdmux/protocol";
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength, ValidateIf } from "class-validator";

import { MuxSessionDto } from "../../terminal/dto/terminal-mux.dto";

/** The session, and the lease its caller holds on it, if any. */
export class SessionTargetDto extends MuxSessionDto {
  @IsOptional()
  @IsUUID()
  leaseId?: string;

  /** How long the request waits for an outcome before answering 202 with the dispatch id. */
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(25_000)
  waitMs?: number;
}

/** The session's two switches: `enabled` alone, `wakeOnNotes` alone, or both. */
export class SessionAutomationDto extends MuxSessionDto {
  @ValidateIf((input: SessionAutomationDto) => input.wakeOnNotes === undefined || input.enabled !== undefined)
  @IsBoolean()
  enabled?: boolean;

  /** Whether a note that waits in the session may wake it. Only while automated input is allowed there. */
  @IsOptional()
  @IsBoolean()
  wakeOnNotes?: boolean;
}

export class SessionSendDto extends SessionTargetDto {
  @IsString()
  @MinLength(1)
  @MaxLength(DISPATCH_TEXT_MAX)
  text!: string;

  /** `false` leaves the text in the input box for a person to read and submit. */
  @IsOptional()
  @IsBoolean()
  submit?: boolean;
}

export class SessionStartDto extends SessionTargetDto {
  @IsString()
  @Matches(/^[a-z][a-z0-9-]{0,31}$/)
  program!: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  @Matches(LAUNCH_VALUE_PATTERN)
  model?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  @Matches(LAUNCH_VALUE_PATTERN)
  effort?: string;

  @IsOptional()
  @IsIn(["default", "acceptEdits", "plan", "bypass", "planBypass", "auto", "cli"])
  permissionMode?: "default" | "acceptEdits" | "plan" | "bypass" | "planBypass" | "auto" | "cli";

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(1024)
  cwd?: string;
}

export class SessionLeaseDto extends MuxSessionDto {
  @IsOptional()
  @IsInt()
  @Min(60)
  @Max(14_400)
  ttlSec?: number;
}

export class LeaseRenewDto {
  @IsOptional()
  @IsInt()
  @Min(60)
  @Max(14_400)
  ttlSec?: number;
}

/** Keys that answer the CLI's question (`keys`), and the question they answer. */
export class SessionKeysDto extends SessionTargetDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(32)
  @IsIn(DISPATCH_KEYS, { each: true })
  keys!: DispatchKey[];

  @IsOptional()
  @IsString()
  @MaxLength(DISPATCH_TEXT_MAX)
  text?: string;

  @IsOptional()
  @IsBoolean()
  submit?: boolean;

  /** The id the agent gave the question the person was shown (`muxAsk.id`); absent when it had none. */
  @IsOptional()
  @IsString()
  @Matches(/^[\x21-\x7e]{1,128}$/)
  askId?: string;
}
