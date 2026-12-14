import { NOTE_LIMITS } from "@pdmux/core";
import { ArrayMaxSize, ArrayMinSize, Equals, IsArray, IsBoolean, IsOptional, IsString, IsUUID, MaxLength, ValidateIf } from "class-validator";

import { ClaimSessionDto } from "../../claims/dto/claim.dto";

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
