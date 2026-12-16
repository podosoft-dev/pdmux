import { Transform } from "class-transformer";
import { ArrayMaxSize, IsArray, IsBoolean, IsOptional, IsString, MaxLength } from "class-validator";

const trim = ({ value }: { value: unknown }): unknown => (typeof value === "string" ? value.trim() : value);

/**
 * An AI program definition as a request carries it. The shape is checked here; what the
 * values may be (`aiProgramProblems` in `@pdmux/core`) is checked by the service, so the
 * settings form and the server refuse the same definitions with the same codes.
 */
export class AiProgramDto {
  @Transform(trim) @IsString() @MaxLength(32) id!: string;
  @Transform(trim) @IsString() @MaxLength(64) label!: string;
  @Transform(trim) @IsString() @MaxLength(64) command!: string;
  @IsOptional() @IsArray() @ArrayMaxSize(8) @IsString({ each: true }) modelArgs?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(8) @IsString({ each: true }) effortArgs?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(16) @IsString({ each: true }) efforts?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(64) @IsString({ each: true }) models?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(16) @IsString({ each: true }) acceptEditsArgs?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(16) @IsString({ each: true }) planArgs?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(16) @IsString({ each: true }) bypassArgs?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(16) @IsString({ each: true }) planBypassArgs?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(16) @IsString({ each: true }) autoArgs?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(16) @IsString({ each: true }) processNames?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(8) @IsString({ each: true }) listModels?: string[];
  @IsOptional() @IsString() @MaxLength(1024) readyPattern?: string;
  @IsOptional() @IsString() @MaxLength(1024) busyPattern?: string;
  @IsOptional() @IsString() @MaxLength(1024) waitingPattern?: string;
  @IsOptional() @IsString() @MaxLength(1024) promptPattern?: string;
  @IsOptional() @IsBoolean() paste?: boolean;
  @Transform(trim) @IsOptional() @IsString() @MaxLength(256) exitText?: string;
}
