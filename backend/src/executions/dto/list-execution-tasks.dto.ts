import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsEnum, IsInt, IsOptional, Max, Min } from 'class-validator';
import { TaskExecutionStatus } from '../../generated/prisma/client.js';

export class ListExecutionTasksDto {
  @ApiPropertyOptional({
    type: 'integer',
    description: '1-based page number.',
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
    description: 'Page size (maximum 100).',
    example: 50,
    minimum: 1,
    maximum: 100,
    default: 50,
  })
  @Type(() => Number)
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 50;

  @ApiPropertyOptional({
    description: 'Optional task execution status filter.',
    enum: TaskExecutionStatus,
    example: TaskExecutionStatus.SKIPPED,
  })
  @IsOptional()
  @IsEnum(TaskExecutionStatus)
  status?: TaskExecutionStatus;
}
