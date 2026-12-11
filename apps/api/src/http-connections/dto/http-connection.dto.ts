import { Transform, Type } from "class-transformer";
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsOptional, IsString, MaxLength, ValidateIf, ValidateNested } from "class-validator";
import { HTTP_CONNECTION_KINDS, JIRA_DEPLOYMENTS } from "@pdmux/core";

const trim = ({ value }: { value: unknown }): unknown => (typeof value === "string" ? value.trim() : value);

export class HttpConnectionHeaderDto {
  @Transform(trim) @IsString() @MaxLength(64) name!: string;
  /** Absent on an edit: keep the saved value. Never trimmed — a key is what it is. */
  @IsOptional() @IsString() @MaxLength(4096) value?: string;
}

/**
 * A connection as a request carries it. The shape is checked here; what the values may
 * be (`httpConnectionProblems` in `@pdmux/core`) is checked by the service, so the
 * settings form and the server refuse the same connections with the same codes.
 */
export class HttpConnectionDto {
  @Transform(trim) @IsString() @MaxLength(48) name!: string;
  @Transform(trim) @IsString() @MaxLength(2048) baseUrl!: string;
  @IsArray() @ArrayMaxSize(8) @IsString({ each: true }) methods!: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(16) @ValidateNested({ each: true }) @Type(() => HttpConnectionHeaderDto) headers?: HttpConnectionHeaderDto[];
  @IsOptional() @IsBoolean() internal?: boolean;
  /** Absent: `http`. */
  @IsOptional() @IsIn(HTTP_CONNECTION_KINDS) kind?: string;
  @IsOptional() @ValidateIf((_, value) => value !== null) @IsIn(JIRA_DEPLOYMENTS) deployment?: string | null;
  @IsOptional() @ValidateIf((_, value) => value !== null) @Transform(trim) @IsString() @MaxLength(2048) siteUrl?: string | null;
}
