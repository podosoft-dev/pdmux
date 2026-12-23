import { Type } from "class-transformer";
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsOptional, IsString, IsUUID, MaxLength, ValidateIf, ValidateNested } from "class-validator";
import { HOST_CREDENTIAL_KINDS, type HostCredentialKind } from "@pdmux/core";
import { SIGN_IN_PROGRAMS, type SignInProgram } from "../cli-commands";

/** `{ tag }` or `{ hostId }`; the service refuses both and neither. */
export class HostCredentialTargetDto {
  @ValidateIf((_, value) => value !== undefined) @IsString() @MaxLength(64) tag?: string;
  @ValidateIf((_, value) => value !== undefined) @IsUUID() hostId?: string;
}

/**
 * Shapes only. What the values may be (`hostCredentialProblems` in `@pdmux/core`) is checked by the service, so the
 * settings form and the server refuse the same ones with the same codes.
 *
 * ⚠ THE VALUE IS NEVER TRIMMED OR CUT, and `null` is not "keep": only leaving it out keeps the stored one.
 */
export class CreateHostCredentialDto {
  @IsString() @MaxLength(256) name!: string;
  @IsIn(HOST_CREDENTIAL_KINDS) kind!: HostCredentialKind;
  @IsString() @MaxLength(1024) target!: string;
  @IsOptional() @IsBoolean() replaceExisting?: boolean;
  @ValidateIf((_, value) => value !== undefined) @IsString() value?: string;
  @IsArray() @ArrayMaxSize(64) @ValidateNested({ each: true }) @Type(() => HostCredentialTargetDto) targets!: HostCredentialTargetDto[];
}

export class UpdateHostCredentialDto {
  @IsOptional() @IsString() @MaxLength(256) name?: string;
  @IsOptional() @IsIn(HOST_CREDENTIAL_KINDS) kind?: HostCredentialKind;
  @IsOptional() @IsString() @MaxLength(1024) target?: string;
  @IsOptional() @IsBoolean() replaceExisting?: boolean;
  @ValidateIf((_, value) => value !== undefined) @IsString() value?: string;
  @IsArray() @ArrayMaxSize(64) @ValidateNested({ each: true }) @Type(() => HostCredentialTargetDto) targets!: HostCredentialTargetDto[];
}

export class PreviewHostCredentialDto {
  @IsOptional() @IsUUID() id?: string;
  @IsOptional() @IsIn(HOST_CREDENTIAL_KINDS) kind?: HostCredentialKind;
  @IsOptional() @IsString() @MaxLength(1024) target?: string;
  @IsArray() @ArrayMaxSize(64) @ValidateNested({ each: true }) @Type(() => HostCredentialTargetDto) targets!: HostCredentialTargetDto[];
}

/** One host, or every host the credential stands on. */
export class ApplyHostCredentialDto {
  @ValidateIf((_, value) => value !== undefined) @IsUUID() hostId?: string;
}

/** Which CLI is signed in; the command is the server's. */
export class StartSignInDto {
  @IsIn(SIGN_IN_PROGRAMS) program!: SignInProgram;
}
