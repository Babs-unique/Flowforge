import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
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

export class CreateTaskDto {
  @ApiProperty({
    description: 'Unique lowercase kebab-case task key within the version.',
    example: 'notify-finance',
    pattern: '^[a-z][a-z0-9-]*$',
    maxLength: 128,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Matches(/^[a-z][a-z0-9-]*$/)
  @MaxLength(128)
  taskKey!: string;

  @ApiProperty({
    description: 'Task display name; trimmed.',
    example: 'Notify Finance',
    minLength: 2,
    maxLength: 255,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @MinLength(2)
  @MaxLength(255)
  name!: string;

  @ApiPropertyOptional({
    type: 'string',
    description: 'Optional task description; trimmed.',
    example: 'Notify finance after payment capture.',
    maxLength: 10_000,
    nullable: true,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsString()
  @MaxLength(10_000)
  description?: string | null;

  @ApiProperty({
    description:
      'Registered worker handler key. A workflow may reference a handler not yet registered on a worker; claims wait until a compatible worker can claim it.',
    example: 'example.echo',
    pattern: '^[a-z][a-z0-9._-]*$',
    maxLength: 128,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsString()
  @Matches(/^[a-z][a-z0-9._-]*$/)
  @MaxLength(128)
  handlerKey!: string;

  @ApiProperty({
    description: 'Handler-specific JSON configuration object.',
    type: 'object',
    additionalProperties: true,
    example: { channel: 'email', recipient: 'finance@example.test' },
  })
  @IsObject()
  configuration!: Prisma.InputJsonObject;

  @ApiPropertyOptional({
    type: 'integer',
    description: 'Optional task timeout in seconds (1 to 604800).',
    example: 120,
    minimum: 1,
    maximum: MAX_DELAY_SECONDS,
    nullable: true,
  })
  @ValidateIf((_, value) => value !== undefined && value !== null)
  @IsInt()
  @Min(1)
  @Max(MAX_DELAY_SECONDS)
  timeoutSeconds?: number | null;

  @ApiPropertyOptional({
    description: 'Maximum attempts including the first attempt.',
    example: 4,
    minimum: 1,
    maximum: 100,
    default: 1,
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsInt()
  @Min(1)
  @Max(100)
  maxAttempts?: number;

  @ApiPropertyOptional({
    description: 'Initial retry delay in seconds.',
    example: 10,
    minimum: 0,
    maximum: MAX_DELAY_SECONDS,
    default: 5,
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsInt()
  @Min(0)
  @Max(MAX_DELAY_SECONDS)
  retryInitialDelaySeconds?: number;

  @ApiPropertyOptional({
    description:
      'Maximum retry delay in seconds; must be greater than or equal to retryInitialDelaySeconds.',
    example: 300,
    minimum: 0,
    maximum: MAX_DELAY_SECONDS,
    default: 300,
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsInt()
  @Min(0)
  @Max(MAX_DELAY_SECONDS)
  retryMaxDelaySeconds?: number;

  @ApiPropertyOptional({
    description: 'Exponential backoff multiplier (at most 2 decimal places).',
    example: 1.5,
    minimum: 1,
    maximum: 10,
    default: 2,
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(1)
  @Max(10)
  retryBackoffMultiplier?: number;

  @ApiPropertyOptional({
    description: 'Retry jitter ratio (at most 4 decimal places).',
    example: 0.1,
    minimum: 0,
    maximum: 1,
    default: 0.2,
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsNumber({ maxDecimalPlaces: 4 })
  @Min(0)
  @Max(1)
  retryJitterRatio?: number;
}
