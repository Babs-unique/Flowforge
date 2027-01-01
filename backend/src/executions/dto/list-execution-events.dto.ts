import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';

export class ListExecutionEventsDto {
  @ApiPropertyOptional({
    type: 'integer',
    description:
      '1-based page number. Ignored when cursor is supplied; use nextCursor/hasMore for keyset continuation.',
    example: 1,
    minimum: 1,
    maximum: 1_000_000,
    default: 1,
  })
  @Type(() => Number)
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1_000_000)
  page = 1;

  @ApiPropertyOptional({
    type: 'integer',
    description: 'Page size (maximum 200).',
    example: 50,
    minimum: 1,
    maximum: 200,
    default: 50,
  })
  @Type(() => Number)
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(200)
  limit = 50;

  @ApiPropertyOptional({
    description:
      'Opaque event UUID cursor from a previous response nextCursor. Must belong to this execution.',
    format: 'uuid',
    example: 'c6d7e8f9-a0b1-4c2d-9e3f-4a5b6c7d8e90',
  })
  @IsOptional()
  @IsUUID('4')
  cursor?: string;

  @ApiPropertyOptional({
    description: 'Chronological sort order.',
    enum: ['asc', 'desc'],
    default: 'asc',
    example: 'asc',
  })
  @IsOptional()
  @IsIn(['asc', 'desc'])
  order: 'asc' | 'desc' = 'asc';
}
