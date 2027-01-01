import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ApprovalStatus,
  TaskAttemptStatus,
  TaskExecutionStatus,
  WorkflowExecutionStatus,
} from '../../generated/prisma/client.js';

export class TaskReferenceDto {
  @ApiProperty({ example: 'notify-finance' })
  taskKey!: string;

  @ApiProperty({ example: 'Notify Finance' })
  name!: string;

  @ApiProperty({ example: 'example.echo' })
  handlerKey!: string;
}

export class ApprovalTaskReferenceDto {
  @ApiProperty({
    format: 'uuid',
    example: 'c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f',
  })
  taskDefinitionId!: string;

  @ApiProperty({
    enum: TaskExecutionStatus,
    example: TaskExecutionStatus.WAITING_APPROVAL,
  })
  status!: TaskExecutionStatus;

  @ApiProperty({ type: TaskReferenceDto })
  taskDefinition!: TaskReferenceDto;
}

export class ApprovalDto {
  @ApiProperty({
    format: 'uuid',
    example: 'e3f4a5b6-c7d8-4e9f-8a0b-1c2d3e4f5a60',
  })
  id!: string;

  @ApiProperty({
    format: 'uuid',
    example: '9c0d1e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f',
  })
  workflowExecutionId!: string;

  @ApiProperty({
    format: 'uuid',
    example: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
  })
  taskExecutionId!: string;

  @ApiProperty({
    type: 'string', enum: ApprovalStatus, example: ApprovalStatus.PENDING })
  status!: ApprovalStatus;

  @ApiProperty({
    type: 'string',
    format: 'uuid',
    nullable: true,
    example: '0d8f1f9a-6b8e-4c7f-9a1d-2b3c4d5e6f70',
  })
  decidedByUserId!: string | null;

  @ApiProperty({
    type: 'string',
    format: 'date-time',
    nullable: true,
    example: '2026-12-30T12:10:00.000Z',
  })
  decidedAt!: string | null;

  @ApiProperty({
    type: 'string', nullable: true, example: 'Approved for release.' })
  decisionComment!: string | null;

  @ApiProperty({ format: 'date-time', example: '2026-12-30T12:00:00.000Z' })
  createdAt!: string;

  @ApiProperty({ format: 'date-time', example: '2026-12-30T12:00:00.000Z' })
  updatedAt!: string;

  @ApiPropertyOptional({ type: ApprovalTaskReferenceDto })
  taskExecution?: ApprovalTaskReferenceDto;
}

export class OutboxDto {
  @ApiProperty({
    format: 'uuid',
    example: 'f4a5b6c7-d8e9-4f0a-9b1c-2d3e4f5a6b70',
  })
  id!: string;

  @ApiProperty({ example: 'task.execution.dispatch' })
  eventType!: string;

  @ApiProperty({ example: 'TaskExecution' })
  aggregateType!: string;

  @ApiProperty({
    format: 'uuid',
    example: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
  })
  aggregateId!: string;

  @ApiProperty({
    type: 'string', example: 'PUBLISHED' })
  status!: string;

  @ApiProperty({ example: 1 })
  attempts!: number;

  @ApiProperty({
    type: 'string', nullable: true, example: null })
  lastError!: string | null;

  @ApiProperty({ format: 'date-time', example: '2026-12-30T12:00:00.000Z' })
  createdAt!: string;

  @ApiProperty({ format: 'date-time', example: '2026-12-30T12:00:00.000Z' })
  updatedAt!: string;

  @ApiProperty({
    type: 'string',
    format: 'date-time',
    nullable: true,
    example: '2026-12-30T12:00:01.000Z',
  })
  publishedAt!: string | null;
}

export class TaskAttemptDto {
  @ApiProperty({
    format: 'uuid',
    example: 'b5c6d7e8-f9a0-4b1c-8d2e-3f4a5b6c7d80',
  })
  id!: string;

  @ApiProperty({
    type: 'string', example: 1 })
  attemptNumber!: number;

  @ApiProperty({ enum: TaskAttemptStatus, example: TaskAttemptStatus.RUNNING })
  status!: TaskAttemptStatus;

  @ApiProperty({
    type: 'string', nullable: true, example: 'worker-1' })
  workerId!: string | null;

  @ApiProperty({ format: 'date-time', example: '2026-12-30T12:00:00.000Z' })
  startedAt!: string;

  @ApiProperty({
    type: 'string',
    format: 'date-time',
    nullable: true,
    example: '2026-12-30T12:00:05.000Z',
  })
  lastHeartbeatAt!: string | null;

  @ApiProperty({
    type: 'string',
    format: 'date-time',
    nullable: true,
    example: null,
  })
  completedAt!: string | null;

  @ApiProperty({
    type: 'object',
    additionalProperties: true, nullable: true, example: null })
  error!: Record<string, unknown> | null;

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: true, nullable: true, example: { echoed: true } })
  result?: Record<string, unknown> | null;

  @ApiProperty({ format: 'date-time', example: '2026-12-30T12:00:00.000Z' })
  createdAt!: string;
}

export class ExecutionTaskDto {
  @ApiProperty({
    format: 'uuid',
    example: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
  })
  id!: string;

  @ApiProperty({
    format: 'uuid',
    example: '9c0d1e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f',
  })
  workflowExecutionId!: string;

  @ApiProperty({
    format: 'uuid',
    example: '74e4f07c-0df7-4fb1-afcc-8b85568f4e22',
  })
  workflowVersionId!: string;

  @ApiProperty({
    format: 'uuid',
    example: 'c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f',
  })
  taskDefinitionId!: string;

  @ApiProperty({
    enum: TaskExecutionStatus,
    example: TaskExecutionStatus.QUEUED,
  })
  status!: TaskExecutionStatus;

  @ApiPropertyOptional({
    type: 'string', nullable: true, example: null })
  input?: Record<string, unknown> | null;

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: true, nullable: true, example: null })
  result?: Record<string, unknown> | null;

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: true, nullable: true, example: null })
  error?: Record<string, unknown> | null;

  @ApiProperty({ example: 0 })
  attemptCount!: number;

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

  @ApiProperty({
    type: 'string',
    format: 'date-time',
    nullable: true,
    example: null,
  })
  nextRetryAt!: string | null;

  @ApiProperty({ format: 'date-time', example: '2026-12-30T12:00:00.000Z' })
  createdAt!: string;

  @ApiProperty({ format: 'date-time', example: '2026-12-30T12:00:00.000Z' })
  updatedAt!: string;

  @ApiProperty({
    type: 'string', format: 'date-time', nullable: true, example: null })
  startedAt!: string | null;

  @ApiProperty({
    type: 'string', format: 'date-time', nullable: true, example: null })
  completedAt!: string | null;

  @ApiPropertyOptional({ type: TaskReferenceDto })
  taskDefinition?: TaskReferenceDto;
}

export class ExecutionLeaseDto {
  @ApiProperty({ example: 'worker-1' })
  workerId!: string;

  @ApiProperty({ example: 'ONLINE' })
  status!: string;

  @ApiProperty({
    type: 'string',
    format: 'date-time',
    nullable: true,
    example: '2026-12-30T12:00:05.000Z',
  })
  lastHeartbeatAt!: string | null;

  @ApiProperty({ format: 'date-time', example: '2026-12-30T12:00:30.000Z' })
  leaseExpiresAt!: string;

  @ApiProperty({ example: false })
  leaseExpired!: boolean;

  @ApiPropertyOptional({
    format: 'date-time',
    example: '2026-12-30T12:00:00.000Z',
  })
  leaseAcquiredAt?: string;

  @ApiPropertyOptional({
    type: 'string',
    format: 'date-time',
    nullable: true,
    example: '2026-12-30T12:00:05.000Z',
  })
  leaseRenewedAt?: string | null;

  @ApiProperty({
    type: 'string',
    example: '12',
    description:
      'Monotonic fencing generation. The secret lease token is never exposed.',
  })
  fencingToken!: string;
}

export class ExecutionTaskInspectionDto extends ExecutionTaskDto {
  @ApiPropertyOptional({
    type: ExecutionLeaseDto,
    nullable: true,
    description:
      'Safe worker and lease inspection fields; never includes leaseToken.',
  })
  worker?: ExecutionLeaseDto | null;

  @ApiPropertyOptional({
    type: 'object',
    properties: { total: { type: 'integer', example: 1 } },
    description: 'Attempt count summary rather than full attempt rows.',
  })
  attempts?: { total: number };

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: true,
    nullable: true,
    description: 'Current approval request summary for the task.',
  })
  approvalRequest?: Record<string, unknown> | null;
}

export class ExecutionCreatedDto {
  @ApiProperty({
    format: 'uuid',
    example: '9c0d1e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f',
  })
  id!: string;

  @ApiProperty({
    format: 'uuid',
    example: '590fcdd7-6e9a-4f7c-94ca-0764d1ed14bb',
  })
  organizationId!: string;

  @ApiProperty({
    format: 'uuid',
    example: '74e4f07c-0df7-4fb1-afcc-8b85568f4e22',
  })
  workflowVersionId!: string;

  @ApiProperty({
    enum: WorkflowExecutionStatus,
    example: WorkflowExecutionStatus.PENDING,
  })
  status!: WorkflowExecutionStatus;

  @ApiProperty({
    type: 'string', nullable: true })
  correlationId!: string | null;

  @ApiProperty({
    type: 'string', nullable: true })
  traceId!: string | null;

  @ApiPropertyOptional({
    nullable: true,
    type: 'object',
    additionalProperties: true,
    example: { orderId: 'order-001' },
  })
  input?: Record<string, unknown> | null;

  @ApiProperty({ format: 'date-time', example: '2026-12-30T12:00:00.000Z' })
  createdAt!: string;

  @ApiProperty({ type: () => [ExecutionTaskDto] })
  taskExecutions!: ExecutionTaskDto[];
}

export class ExecutionControlDto {
  @ApiProperty({
    format: 'uuid',
    example: '9c0d1e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f',
  })
  id!: string;

  @ApiProperty({
    format: 'uuid',
    example: '590fcdd7-6e9a-4f7c-94ca-0764d1ed14bb',
  })
  organizationId!: string;

  @ApiProperty({
    format: 'uuid',
    example: '74e4f07c-0df7-4fb1-afcc-8b85568f4e22',
  })
  workflowVersionId!: string;

  @ApiProperty({
    enum: WorkflowExecutionStatus,
    example: WorkflowExecutionStatus.PAUSED,
  })
  status!: WorkflowExecutionStatus;

  @ApiPropertyOptional({ nullable: true, type: 'object', additionalProperties: true })
  input?: Record<string, unknown> | null;

  @ApiPropertyOptional({ nullable: true, type: 'object', additionalProperties: true })
  result?: Record<string, unknown> | null;

  @ApiPropertyOptional({ nullable: true, type: 'object', additionalProperties: true })
  error?: Record<string, unknown> | null;

  @ApiProperty({ format: 'date-time' })
  createdAt!: string;

  @ApiProperty({
    type: 'string', format: 'date-time', nullable: true })
  startedAt!: string | null;

  @ApiProperty({
    type: 'string', format: 'date-time', nullable: true })
  completedAt!: string | null;

  @ApiProperty({ format: 'date-time' })
  updatedAt!: string;
}

export class ExecutionDetailDto {
  @ApiProperty({
    format: 'uuid',
    example: '9c0d1e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f',
  })
  id!: string;

  @ApiProperty({
    format: 'uuid',
    example: '590fcdd7-6e9a-4f7c-94ca-0764d1ed14bb',
  })
  organizationId!: string;

  @ApiProperty({
    format: 'uuid',
    example: '0ffaf9ae-ea3c-49cf-9cfa-770b4051d7b2',
  })
  workflowId!: string;

  @ApiProperty({
    format: 'uuid',
    example: '74e4f07c-0df7-4fb1-afcc-8b85568f4e22',
  })
  workflowVersionId!: string;

  @ApiProperty({
    enum: WorkflowExecutionStatus,
    example: WorkflowExecutionStatus.RUNNING,
  })
  status!: WorkflowExecutionStatus;

  @ApiProperty({
    type: 'string',
    nullable: true,
    example: '6f1e2d3c-4b5a-4968-8776-655443322110',
  })
  correlationId!: string | null;

  @ApiProperty({
    type: 'string',
    nullable: true,
    example: '4bf92f3577b34da6a3ce929d0e0e4736',
  })
  traceId!: string | null;

  @ApiPropertyOptional({
    nullable: true,
    type: 'object',
    additionalProperties: true,
    example: { orderId: 'order-001' },
  })
  input?: Record<string, unknown> | null;

  @ApiPropertyOptional({
    nullable: true,
    type: 'object',
    additionalProperties: true,
    example: null,
  })
  result?: Record<string, unknown> | null;

  @ApiPropertyOptional({
    nullable: true,
    type: 'object',
    additionalProperties: true,
    example: null,
  })
  error?: Record<string, unknown> | null;

  @ApiProperty({ format: 'date-time', example: '2026-12-30T12:00:00.000Z' })
  createdAt!: string;

  @ApiProperty({
    type: 'string', format: 'date-time', nullable: true, example: null })
  startedAt!: string | null;

  @ApiProperty({
    type: 'string', format: 'date-time', nullable: true, example: null })
  completedAt!: string | null;

  @ApiProperty({ format: 'date-time', example: '2026-12-30T12:00:00.000Z' })
  updatedAt!: string;

  @ApiPropertyOptional({ type: () => [ApprovalDto] })
  approvals?: ApprovalDto[];

  @ApiPropertyOptional({ type: () => [ExecutionDetailTaskDto] })
  taskExecutions?: ExecutionDetailTaskDto[];

  @ApiPropertyOptional({ type: () => [OutboxDto] })
  outbox?: OutboxDto[];
}

export class ExecutionSummaryDto {
  @ApiProperty({
    format: 'uuid',
    example: '9c0d1e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f',
  })
  id!: string;

  @ApiProperty({
    format: 'uuid',
    example: '590fcdd7-6e9a-4f7c-94ca-0764d1ed14bb',
  })
  organizationId!: string;

  @ApiProperty({
    format: 'uuid',
    example: '0ffaf9ae-ea3c-49cf-9cfa-770b4051d7b2',
  })
  workflowId!: string;

  @ApiProperty({
    format: 'uuid',
    example: '74e4f07c-0df7-4fb1-afcc-8b85568f4e22',
  })
  workflowVersionId!: string;

  @ApiProperty({
    enum: WorkflowExecutionStatus,
    example: WorkflowExecutionStatus.COMPLETED,
  })
  status!: WorkflowExecutionStatus;

  @ApiProperty({
    type: 'string', nullable: true })
  correlationId!: string | null;

  @ApiProperty({
    type: 'string', nullable: true })
  traceId!: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt!: string;

  @ApiProperty({
    type: 'string', format: 'date-time', nullable: true })
  startedAt!: string | null;

  @ApiProperty({
    type: 'string', format: 'date-time', nullable: true })
  completedAt!: string | null;

  @ApiProperty({ format: 'date-time' })
  updatedAt!: string;

  @ApiProperty({
    type: 'object',
    additionalProperties: true, nullable: true })
  error!: Record<string, unknown> | null;

  @ApiProperty({
    type: 'object',
    properties: {
      total: { type: 'integer', example: 5 },
      byStatus: {
        type: 'object',
        additionalProperties: { type: 'integer' },
        example: { COMPLETED: 3, FAILED: 1, SKIPPED: 1 },
      },
      retrying: { type: 'integer', example: 0 },
      skipped: { type: 'integer', example: 1 },
      nextRetryAt: {
        type: 'string',
        format: 'date-time',
        nullable: true,
        example: null,
      },
    },
  })
  tasks!: Record<string, unknown>;

  @ApiProperty({
    type: 'object',
    properties: { total: { type: 'integer', example: 4 } },
  })
  attempts!: { total: number };

  @ApiProperty({
    type: 'object',
    properties: {
      total: { type: 'integer', example: 0 },
      byStatus: {
        type: 'object',
        additionalProperties: { type: 'integer' },
        example: {},
      },
    },
  })
  approvals!: Record<string, unknown>;
}

export class ExecutionTaskAttemptsDto {
  @ApiProperty({
    format: 'uuid',
    example: '9c0d1e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f',
  })
  executionId!: string;

  @ApiProperty({
    type: 'object',
    properties: {
      id: { type: 'string', format: 'uuid' },
      taskDefinitionId: { type: 'string', format: 'uuid' },
      status: { type: 'string', example: 'FAILED' },
      attemptCount: { type: 'integer', example: 1 },
      maxAttempts: { type: 'integer', example: 1 },
      nextRetryAt: {
        type: 'string',
        format: 'date-time',
        nullable: true,
        example: null,
      },
      taskDefinition: {
        type: 'object',
        properties: {
          taskKey: { type: 'string', example: 'branch-root' },
          name: { type: 'string', example: 'Branch Root' },
          handlerKey: { type: 'string', example: 'example.echo' },
        },
      },
      attempts: {
        type: 'array',
        items: { $ref: '#/components/schemas/TaskAttemptDto' },
      },
    },
  })
  task!: Record<string, unknown>;

  @ApiProperty({
    type: 'object',
    properties: {
      attemptCount: { type: 'integer', example: 1 },
      maxAttempts: { type: 'integer', example: 1 },
      remainingAttempts: { type: 'integer', example: 0 },
      nextRetryAt: {
        type: 'string',
        format: 'date-time',
        nullable: true,
        example: null,
      },
    },
  })
  retries!: Record<string, unknown>;
}

export class ExecutionBranchesDto {
  @ApiProperty({
    format: 'uuid',
    example: '9c0d1e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f',
  })
  executionId!: string;

  @ApiProperty({
    type: 'array',
    items: {
      type: 'object',
      properties: {
        taskExecutionId: { type: 'string', format: 'uuid' },
        taskKey: { type: 'string', example: 'branch-success' },
        name: { type: 'string', example: 'Success Branch' },
        status: { type: 'string', example: 'SKIPPED' },
        completedAt: { type: 'string', format: 'date-time', nullable: true },
        reason: { type: 'string', nullable: true, example: 'DEPENDENCY_CONDITION_NOT_MET' },
      },
    },
  })
  skipped!: Array<Record<string, unknown>>;

  @ApiProperty({
    type: 'array',
    items: {
      type: 'object',
      properties: {
        taskExecutionId: { type: 'string', format: 'uuid' },
        taskDefinitionId: { type: 'string', format: 'uuid' },
        taskKey: { type: 'string', example: 'branch-join' },
        name: { type: 'string', example: 'Join Branch' },
        handlerKey: { type: 'string', example: 'example.echo' },
        status: { type: 'string', example: 'COMPLETED' },
        dependencies: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              predecessorTaskExecutionId: { type: 'string', format: 'uuid' },
              predecessorTaskKey: { type: 'string', example: 'branch-failure' },
              predecessorStatus: { type: 'string', example: 'COMPLETED' },
              condition: { type: 'string', example: 'SUCCESS' },
            },
          },
        },
        skipped: { type: 'boolean', example: false },
        skipReason: { type: 'string', nullable: true, example: null },
      },
    },
  })
  branches!: Array<Record<string, unknown>>;
}

export class ExecutionEventDto {
  @ApiProperty({
    format: 'uuid',
    example: 'c6d7e8f9-a0b1-4c2d-9e3f-4a5b6c7d8e90',
  })
  id!: string;

  @ApiProperty({
    format: 'uuid',
    example: '9c0d1e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f',
  })
  workflowExecutionId!: string;

  @ApiProperty({
    type: 'string',
    format: 'uuid',
    nullable: true,
    example: null,
  })
  taskExecutionId!: string | null;

  @ApiProperty({ example: 'workflow.execution.created' })
  eventType!: string;

  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    example: { correlationId: '6f1e2d3c-4b5a-4968-8776-655443322110' },
  })
  payload!: Record<string, unknown>;

  @ApiProperty({ format: 'date-time', example: '2026-12-30T12:00:00.000Z' })
  occurredAt!: string;

  @ApiProperty({ format: 'date-time', example: '2026-12-30T12:00:00.000Z' })
  createdAt!: string;
}

export class ExecutionEventsPageDto {
  @ApiProperty({ type: () => [ExecutionEventDto] })
  data!: ExecutionEventDto[];

  @ApiProperty({ example: 1 })
  page!: number;

  @ApiProperty({ example: 50 })
  limit!: number;

  @ApiProperty({ example: 12 })
  total!: number;

  @ApiProperty({ example: 1 })
  totalPages!: number;

  @ApiProperty({
    type: 'string',
    format: 'uuid',
    nullable: true,
    description:
      'Opaque keyset cursor pointing at the last returned event; null when no more rows.',
  })
  nextCursor!: string | null;

  @ApiProperty({ example: false })
  hasMore!: boolean;

  @ApiProperty({ enum: ['asc', 'desc'], example: 'asc' })
  order!: 'asc' | 'desc';
}

export class ExecutionLeaseDetailDto {
  @ApiProperty({ example: 'worker-1' })
  workerId!: string;

  @ApiProperty({
    type: 'string',
    example: '12',
    description:
      'Monotonic fencing generation. The secret lease token is never exposed.',
  })
  fencingToken!: string;

  @ApiProperty({
    type: 'string', format: 'date-time', example: '2026-12-30T12:00:00.000Z' })
  acquiredAt!: string;

  @ApiProperty({ format: 'date-time', example: '2026-12-30T12:00:30.000Z' })
  expiresAt!: string;

  @ApiProperty({
    type: 'string',
    format: 'date-time',
    nullable: true,
    example: '2026-12-30T12:00:05.000Z',
  })
  renewedAt!: string | null;

  @ApiProperty({ example: false })
  expired!: boolean;

  @ApiProperty({
    type: 'object',
    properties: {
      status: { type: 'string', example: 'ONLINE' },
      lastHeartbeatAt: {
        type: 'string',
        format: 'date-time',
        nullable: true,
        example: '2026-12-30T12:00:05.000Z',
      },
    },
  })
  worker!: { status: string; lastHeartbeatAt: string | null };
}

export class ExecutionDetailTaskDto extends ExecutionTaskDto {
  @ApiPropertyOptional({
    type: ExecutionLeaseDetailDto,
    nullable: true,
    description:
      'Safe worker and lease inspection fields; never includes leaseToken.',
  })
  lease?: ExecutionLeaseDetailDto | null;

  @ApiPropertyOptional({
    type: 'object',
    nullable: true,
    additionalProperties: true,
    description: 'Current approval request summary for the task.',
  })
  approvalRequest?: Record<string, unknown> | null;

  @ApiPropertyOptional({ type: () => [TaskAttemptDto] })
  attempts?: TaskAttemptDto[];
}
