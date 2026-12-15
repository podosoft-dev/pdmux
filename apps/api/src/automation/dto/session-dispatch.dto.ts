import { DISPATCH_TEXT_MAX, LAUNCH_VALUE_PATTERN } from "@pdmux/protocol";
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength } from "class-validator";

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

export class SessionAutomationDto extends MuxSessionDto {
  @IsBoolean()
  enabled!: boolean;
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
  @IsIn(["default", "acceptEdits", "plan", "bypass", "planBypass", "auto"])
  permissionMode?: "default" | "acceptEdits" | "plan" | "bypass" | "planBypass" | "auto";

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
