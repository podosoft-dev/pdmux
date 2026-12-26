import { CLAIM_LIMITS, CLAIM_STAGES, type ClaimStage } from "@pdmux/core";
import { ArrayMaxSize, Equals, IsArray, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, ValidateIf } from "class-validator";

import { MuxSessionDto } from "../../terminal/dto/terminal-mux.dto";
import { IsSessionId } from "../../terminal/session-id";

/**
 * What a body may carry. The claim's own limits (`CLAIM_LIMITS`: 200 characters for a
 * repository, 50 patterns of 300, ...) are checked by the service, which answers with the
 * sentence that names the rule; these only keep a body from being arbitrarily large.
 */
const TEXT_MAX = 1024;
const PATHS_MAX = CLAIM_LIMITS.paths * 2;
const TMUX_ID = /^\$[0-9]{1,16}$/;

/**
 * The owning session: the host and the session as automation names it (`backend`, then the
 * native `sessionId` or the tmux `tmuxId`).
 */
export class ClaimSessionDto extends MuxSessionDto {
  @IsUUID()
  hostId!: string;
}

export class ClaimSetDto extends ClaimSessionDto {
  @IsString()
  @MaxLength(TEXT_MAX)
  repo!: string;

  @IsOptional()
  @IsString()
  @MaxLength(TEXT_MAX)
  issue?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(TEXT_MAX)
  branch?: string | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(PATHS_MAX)
  @IsString({ each: true })
  @MaxLength(TEXT_MAX, { each: true })
  paths?: string[];

  @IsIn(CLAIM_STAGES)
  stage!: ClaimStage;

  @IsOptional()
  @IsInt()
  @Min(CLAIM_LIMITS.ttlMinSec)
  @Max(CLAIM_LIMITS.ttlMaxSec)
  ttlSec?: number;
}

/** The asker's session is optional: without it every claim in the repository is compared. */
export class ClaimCheckDto {
  @IsString()
  @MaxLength(TEXT_MAX)
  repo!: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(PATHS_MAX)
  @IsString({ each: true })
  @MaxLength(TEXT_MAX, { each: true })
  paths?: string[];

  /** The asker's session, both or neither: `hostId` and `backend`, then its id. */
  @ValidateIf((value: ClaimCheckDto) => value.hostId !== undefined || value.backend !== undefined || value.sessionId !== undefined || value.tmuxId !== undefined)
  @IsUUID()
  hostId?: string;

  @ValidateIf((value: ClaimCheckDto) => value.hostId !== undefined || value.backend !== undefined || value.sessionId !== undefined || value.tmuxId !== undefined)
  @IsIn(["native", "tmux"])
  backend?: "native" | "tmux";

  @ValidateIf((value: ClaimCheckDto) => value.backend === "native" || value.sessionId !== undefined)
  @IsSessionId()
  sessionId?: string;

  @ValidateIf((value: ClaimCheckDto) => value.backend === "tmux" || value.tmuxId !== undefined)
  @IsString()
  @Matches(TMUX_ID)
  tmuxId?: string;
}

/**
 * Either the owning session (`hostId`, `backend`, `sessionId` or `tmuxId`), or `force: true`
 * from an administrator. Not both: a forced release says so, and is audited as one.
 */
export class ClaimReleaseDto {
  @IsOptional()
  @Equals(true)
  force?: true;

  @ValidateIf((value: ClaimReleaseDto) => value.force !== true)
  @IsUUID()
  hostId?: string;

  @ValidateIf((value: ClaimReleaseDto) => value.force !== true)
  @IsIn(["native", "tmux"])
  backend?: "native" | "tmux";

  @ValidateIf((value: ClaimReleaseDto) => value.force !== true && (value.backend === "native" || value.sessionId !== undefined))
  @IsSessionId()
  sessionId?: string;

  @ValidateIf((value: ClaimReleaseDto) => value.force !== true && (value.backend === "tmux" || value.tmuxId !== undefined))
  @IsString()
  @Matches(TMUX_ID)
  tmuxId?: string;
}
