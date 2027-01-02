import { NOTE_LIMITS } from "@pdmux/core";
import { Type } from "class-transformer";
import { ArrayMaxSize, ArrayMinSize, Equals, IsArray, IsBoolean, IsIn, IsInt, IsISO8601, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, ValidateIf } from "class-validator";

import { LOCALE_MAX_LENGTH } from "../../auth/account-locale";
import { ClaimSessionDto } from "../../claims/dto/claim.dto";
import { EXCHANGE_PAGE } from "../note-exchange";

/**
 * The note's own rules (`NOTE_LIMITS`: 1000 characters, 20 lines, counted after cleaning) are
 * checked by the service, which answers with the sentence that names the rule; this only keeps
 * a body from being arbitrarily large.
 */
const TEXT_MAX = NOTE_LIMITS.text * 4;

/** A session, named as automation names it: the host, `backend`, then `sessionId` or `tmuxId`. */
export class NoteSessionDto extends ClaimSessionDto {}

export class NoteSendDto extends NoteSessionDto {
  @IsString()
  @MaxLength(TEXT_MAX)
  text!: string;

  /** The sender's own number for this note, taken once: sent again after a lost answer, it never leaves a second note. */
  @IsOptional()
  @IsUUID()
  requestId?: string;
}

/** The notes to mark read: their ids, or `all` for every unread one (a person's "Mark all read"). */
export class NoteAckDto extends NoteSessionDto {
  @IsOptional()
  @Equals(true)
  all?: true;

  @ValidateIf((input: NoteAckDto) => input.all !== true)
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(NOTE_LIMITS.list)
  @IsUUID("all", { each: true })
  ids?: string[];
}

export class NoteAcceptingDto extends NoteSessionDto {
  @IsBoolean()
  accepting!: boolean;
}

/** Longer than any cursor the server gives. */
const CURSOR_MAX = 128;
/** A search is a few words; longer than a session's name is never one. */
const SEARCH_MAX = 200;

/** The query of one session's exchange. `endedAt` names an earlier session with the same id, as an end gives it. */
export class NoteExchangeDto extends NoteSessionDto {
  @IsOptional()
  @IsISO8601({ strict: true })
  endedAt?: string;

  /** A moment the session ran, as an earlier answer's `asOf` gave it: the same session, though it ended since. */
  @IsOptional()
  @IsISO8601({ strict: true })
  at?: string;

  @IsOptional()
  @IsString()
  @MaxLength(CURSOR_MAX)
  cursor?: string;

  /** Notes in the page; `EXCHANGE_PAGE` without it. */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(EXCHANGE_PAGE)
  limit?: number;

  /** The oldest time the reader shows notes of: the answer then also says which of those under the page changed (`revs`). */
  @IsOptional()
  @IsISO8601({ strict: true })
  since?: string;

  /** The screen's language, for what pdmux itself wrote (`noticeLocale`). */
  @IsOptional()
  @IsString()
  @MaxLength(LOCALE_MAX_LENGTH)
  locale?: string;
}

/** The query of the organization's exchanges. */
export class NoteExchangesDto {
  @IsOptional()
  @IsString()
  @MaxLength(SEARCH_MAX)
  q?: string;

  @IsOptional()
  @IsString()
  @MaxLength(CURSOR_MAX)
  cursor?: string;

  /** The screen's language: what the notes read in, and what `q` is looked for in. */
  @IsOptional()
  @IsString()
  @MaxLength(LOCALE_MAX_LENGTH)
  locale?: string;
}

/** A session in the history is identified by its exchange key, not by a reusable tmux id. */
export class NoteHistoryDto extends NoteExchangesDto {
  @IsOptional()
  @IsUUID()
  fromHost?: string;

  @IsOptional()
  @IsUUID()
  toHost?: string;

  @IsOptional()
  @Matches(/^[0-9a-f]{32}$/)
  fromSession?: string;

  @IsOptional()
  @Matches(/^[0-9a-f]{32}$/)
  toSession?: string;

  @IsOptional()
  @IsIn(["read", "unread"])
  read?: "read" | "unread";
}
