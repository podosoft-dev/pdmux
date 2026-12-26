import { IsIn, IsOptional, IsString, IsUUID, Matches, MaxLength, MinLength, ValidateIf } from "class-validator";

export class ChatUnseenDto {
  @IsOptional()
  @IsString()
  @MaxLength(16)
  locale?: string;
}

export class ChatSessionsDto extends ChatUnseenDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  q?: string;

  @IsOptional()
  @IsIn(["all", "new", "ai", "notes"])
  show?: "all" | "new" | "ai" | "notes";

  @IsOptional()
  @IsString()
  @MaxLength(400)
  cursor?: string;
}

/** A time as an answer gave it. */
const MOMENT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const given = (_: object, value: unknown): boolean => value !== undefined;

export class ChatSeenAllDto {
  @IsString()
  @Matches(MOMENT)
  at!: string;
}

/** One session, named either by `chat` or by `hostId`, `backend`, `sessionKey` and, for an ended one, `endedAt`. */
export class ChatSessionNameDto {
  @IsOptional()
  @IsUUID()
  chat?: string;

  @IsOptional()
  @IsUUID()
  hostId?: string;

  @IsOptional()
  @IsIn(["native", "tmux"])
  backend?: "native" | "tmux";

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  sessionKey?: string;

  @IsOptional()
  @Matches(MOMENT)
  endedAt?: string;
}

export class ChatSessionDto extends ChatSessionNameDto {
  @IsOptional()
  @IsString()
  @MaxLength(16)
  locale?: string;
}

/** `at` for both, or the notes' and the answers' own times (`seenTimes`). Null is no time. */
export class ChatSeenDto extends ChatSessionNameDto {
  @ValidateIf(given)
  @Matches(MOMENT)
  at?: string;

  @ValidateIf(given)
  @Matches(MOMENT)
  notesAt?: string;

  @ValidateIf(given)
  @Matches(MOMENT)
  answersAt?: string;
}
