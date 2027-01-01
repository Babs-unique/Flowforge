import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Max,
  Min,
  ValidateIf,
} from 'class-validator';

export const MAX_WORKFLOW_PAGE = 1_000_000;

export class ListWorkflowsDto {
  @ApiPropertyOptional({
    type: 'integer',
    description: '1-based page number.',
    example: 1,
    minimum: 1,
    maximum: MAX_WORKFLOW_PAGE,
    default: 1,
  })
  @Type(() => Number)
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_WORKFLOW_PAGE)
  page = 1;

  @ApiPropertyOptional({
    type: 'integer',
    description: 'Page size (non-archived workflows).',
    example: 20,
    minimum: 1,
    maximum: 100,
    default: 20,
  })
  @Type(() => Number)
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 20;

  @ApiPropertyOptional({
    description: 'Case-insensitive workflow name filter.',
    example: 'Order',
    maxLength: 255,
  })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @MaxLength(255)
  search?: string;
}
