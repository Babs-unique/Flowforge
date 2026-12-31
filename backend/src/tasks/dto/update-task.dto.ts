import { Transform } from 'class-transformer';
import {
  IsInt,
  IsNumber,
  IsObject,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';
import type { Prisma } from '../../generated/prisma/client.js';

const MAX_DELAY_SECONDS = 604_800;

export class UpdateTaskDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @Matches(/^[a-z][a-z0-9-]*$/)
  @MaxLength(128)
  taskKey?: string;

  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @MinLength(2)
  @MaxLength(255)
  name?: string;

  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsString()
  @MaxLength(10_000)
  description?: string | null;

  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @Matches(/^[a-z][a-z0-9._-]*$/)
  @MaxLength(128)
  handlerKey?: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsObject()
  configuration?: Prisma.InputJsonObject;

  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsInt()
  @Min(1)
  @Max(MAX_DELAY_SECONDS)
  timeoutSeconds?: number | null;

  @ValidateIf((_, value) => value !== undefined)
  @IsInt()
  @Min(1)
  @Max(100)
  maxAttempts?: number;

  @ValidateIf((_, value) => value !== undefined)
  @IsInt()
  @Min(0)
  @Max(MAX_DELAY_SECONDS)
  retryInitialDelaySeconds?: number;

  @ValidateIf((_, value) => value !== undefined)
  @IsInt()
  @Min(0)
  @Max(MAX_DELAY_SECONDS)
  retryMaxDelaySeconds?: number;

  @ValidateIf((_, value) => value !== undefined)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  @Max(10)
  retryBackoffMultiplier?: number;

  @ValidateIf((_, value) => value !== undefined)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(1)
  retryJitterRatio?: number;
}
