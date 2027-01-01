import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  DependencyCondition,
  WorkflowVersionStatus,
} from '../../generated/prisma/client.js';

export class WorkflowVersionDto {
  @ApiProperty({
    format: 'uuid',
    example: '74e4f07c-0df7-4fb1-afcc-8b85568f4e22',
  })
  id!: string;

  @ApiProperty({
    format: 'uuid',
    example: '0ffaf9ae-ea3c-49cf-9cfa-770b4051d7b2',
  })
  workflowId!: string;

  @ApiProperty({
    format: 'uuid',
    example: '590fcdd7-6e9a-4f7c-94ca-0764d1ed14bb',
  })
  organizationId!: string;

  @ApiProperty({ example: 1 })
  versionNumber!: number;

  @ApiProperty({
    enum: WorkflowVersionStatus,
    example: WorkflowVersionStatus.DRAFT,
  })
  status!: WorkflowVersionStatus;

  @ApiProperty({
    type: 'string', format: 'date-time', example: '2026-12-30T12:00:00.000Z' })
  createdAt!: string;

  @ApiProperty({
    type: 'string',
    format: 'date-time',
    nullable: true,
    example: '2026-12-30T12:05:00.000Z',
  })
  publishedAt!: string | null;
}

export class WorkflowVersionSummaryDto {
  @ApiProperty({
    format: 'uuid',
    example: '74e4f07c-0df7-4fb1-afcc-8b85568f4e22',
  })
  id!: string;

  @ApiProperty({ example: 1 })
  versionNumber!: number;

  @ApiProperty({
    enum: WorkflowVersionStatus,
    example: WorkflowVersionStatus.PUBLISHED,
  })
  status!: WorkflowVersionStatus;

  @ApiProperty({
    type: 'string', format: 'date-time', example: '2026-12-30T12:00:00.000Z' })
  createdAt!: string;

  @ApiProperty({
    type: 'string',
    format: 'date-time',
    nullable: true,
    example: '2026-12-30T12:05:00.000Z',
  })
  publishedAt!: string | null;
}

export class WorkflowDto {
  @ApiProperty({
    format: 'uuid',
    example: '0ffaf9ae-ea3c-49cf-9cfa-770b4051d7b2',
  })
  id!: string;

  @ApiProperty({
    format: 'uuid',
    example: '590fcdd7-6e9a-4f7c-94ca-0764d1ed14bb',
  })
  organizationId!: string;

  @ApiProperty({
    type: 'string', example: 'Order Processing' })
  name!: string;

  @ApiProperty({
    type: 'string', nullable: true, example: 'Processes incoming orders.' })
  description!: string | null;

  @ApiProperty({ format: 'date-time', example: '2026-12-30T12:00:00.000Z' })
  createdAt!: string;

  @ApiProperty({ format: 'date-time', example: '2026-12-30T12:00:00.000Z' })
  updatedAt!: string;

  @ApiProperty({
    type: 'string',
    format: 'date-time',
    nullable: true,
    example: null,
    description: 'Set when the workflow is archived.',
  })
  archivedAt!: string | null;

  @ApiPropertyOptional({
    type: () => WorkflowVersionSummaryDto,
    nullable: true,
    description: 'Most recent version, present on get response.',
  })
  latestVersion?: WorkflowVersionSummaryDto | null;

  @ApiPropertyOptional({
    type: () => WorkflowVersionDto,
    description: 'Initial DRAFT version, present on create response.',
  })
  initialVersion?: WorkflowVersionDto;
}

export class TaskDefinitionDto {
  @ApiProperty({
    format: 'uuid',
    example: 'c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f',
  })
  id!: string;

  @ApiProperty({
    format: 'uuid',
    example: '74e4f07c-0df7-4fb1-afcc-8b85568f4e22',
  })
  workflowVersionId!: string;

  @ApiProperty({ example: 'notify-finance' })
  taskKey!: string;

  @ApiProperty({ example: 'Notify Finance' })
  name!: string;

  @ApiProperty({
    type: 'string', nullable: true, example: 'Notify finance after capture.' })
  description!: string | null;

  @ApiProperty({ example: 'example.echo' })
  handlerKey!: string;

  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    example: { channel: 'email' },
  })
  configuration!: Record<string, unknown>;

  @ApiProperty({
    type: 'integer', nullable: true, example: 120 })
  timeoutSeconds!: number | null;

  @ApiProperty({ example: 3 })
  maxAttempts!: number;

  @ApiProperty({ example: 5 })
  retryInitialDelaySeconds!: number;

  @ApiProperty({ example: 300 })
  retryMaxDelaySeconds!: number;

  @ApiProperty({ example: 2 })
  retryBackoffMultiplier!: number;

  @ApiProperty({ example: 0.1 })
  retryJitterRatio!: number;

  @ApiProperty({ format: 'date-time', example: '2026-12-30T12:00:00.000Z' })
  createdAt!: string;

  @ApiProperty({ format: 'date-time', example: '2026-12-30T12:00:00.000Z' })
  updatedAt!: string;
}

export class TaskDependencyDto {
  @ApiProperty({
    format: 'uuid',
    example: 'd2e3f4a5-b6c7-4d8e-9f0a-1b2c3d4e5f60',
  })
  id!: string;

  @ApiProperty({
    format: 'uuid',
    example: '74e4f07c-0df7-4fb1-afcc-8b85568f4e22',
  })
  workflowVersionId!: string;

  @ApiProperty({
    format: 'uuid',
    example: 'c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f',
  })
  predecessorTaskId!: string;

  @ApiProperty({
    format: 'uuid',
    example: 'd3e4f5a6-b7c8-4d9e-8f0a-1b2c3d4e5f60',
  })
  dependentTaskId!: string;

  @ApiProperty({
    enum: DependencyCondition,
    example: DependencyCondition.SUCCESS,
  })
  condition!: DependencyCondition;
}

export class CopiedDependencyDto {
  @ApiProperty({
    format: 'uuid',
    example: 'c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f',
  })
  predecessorTaskId!: string;

  @ApiProperty({
    format: 'uuid',
    example: 'd3e4f5a6-b7c8-4d9e-8f0a-1b2c3d4e5f60',
  })
  dependentTaskId!: string;

  @ApiProperty({
    enum: DependencyCondition,
    example: DependencyCondition.SUCCESS,
  })
  condition!: DependencyCondition;
}

export class WorkflowVersionCopyDto extends WorkflowVersionDto {
  @ApiProperty({ type: () => [TaskDefinitionDto] })
  taskDefinitions!: TaskDefinitionDto[];

  @ApiProperty({ type: () => [CopiedDependencyDto] })
  dependencies!: CopiedDependencyDto[];
}
