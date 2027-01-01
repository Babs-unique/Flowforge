import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../auth/decorators/current-user.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/access-token.guard.js';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import { OrganizationRole } from '../../generated/prisma/client.js';
import {
  ApiEnvelopeResponse,
  ApiOperationDoc,
  ApiSessionCookie,
  ApiStandardErrors,
  ApiUuidParam,
} from '../../openapi/decorators.js';
import {
  ExecutionBranchesDto,
  ExecutionControlDto,
  ExecutionCreatedDto,
  ExecutionDetailDto,
  ExecutionEventsPageDto,
  ExecutionSummaryDto,
  ExecutionTaskAttemptsDto,
  ExecutionTaskInspectionDto,
  pageSchema,
  schemaRef,
} from '../../openapi/schemas/index.js';
import { OrganizationRoles } from '../../organizations/decorators/organization-membership.decorator.js';
import { OrganizationMembershipGuard } from '../../organizations/guards/organization-membership.guard.js';
import { CreateExecutionDto } from '../dto/create-execution.dto.js';
import { ListExecutionEventsDto } from '../dto/list-execution-events.dto.js';
import { ListExecutionTasksDto } from '../dto/list-execution-tasks.dto.js';
import { ExecutionsService } from '../services/executions.service.js';

@ApiTags('executions')
@ApiSessionCookie()
@Controller('organizations/:organizationId/workflows/:workflowId/executions')
@UseGuards(AccessTokenGuard, OrganizationMembershipGuard)
export class ExecutionsController {
  constructor(private readonly executions: ExecutionsService) {}

  @Post()
  @ApiOperationDoc(
    'Start a workflow execution',
    'Snapshots the latest published workflow version into a new PENDING execution with task executions and a transactional outbox event. Any organization member may start executions. Archived workflows (409) and workflows without a published version (409) are rejected.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiUuidParam('workflowId', 'Workflow identifier.')
  @ApiEnvelopeResponse({
    status: 201,
    description: 'Execution created and queued for scheduling.',
    model: ExecutionCreatedDto,
    example: {
      id: '9c0d1e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f',
      organizationId: '590fcdd7-6e9a-4f7c-94ca-0764d1ed14bb',
      workflowVersionId: '74e4f07c-0df7-4fb1-afcc-8b85568f4e22',
      status: 'PENDING',
      correlationId: '6f1e2d3c-4b5a-4968-8776-655443322110',
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      input: { orderId: 'order-001' },
      createdAt: '2026-12-30T12:00:00.000Z',
      taskExecutions: [],
    },
  })
  @ApiStandardErrors(400, 401, 403, 404, 409, 429)
  @HttpCode(HttpStatus.CREATED)
  create(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateExecutionDto,
  ) {
    return this.executions.create(organizationId, workflowId, user.id, dto);
  }

  @Post(':executionId/pause')
  @OrganizationRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN)
  @ApiOperationDoc(
    'Pause a running workflow execution',
    'Requires OWNER or ADMIN. Pauses scheduler dispatch and worker claims while preserving active work. Pausing a non-running execution returns 409.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiUuidParam('workflowId', 'Workflow identifier.')
  @ApiUuidParam('executionId', 'Workflow execution identifier.')
  @ApiEnvelopeResponse({
    status: 200,
    description: 'Execution paused.',
    model: ExecutionControlDto,
  })
  @ApiStandardErrors(400, 401, 403, 404, 429)
  @ApiStandardErrors(409)
  @HttpCode(HttpStatus.OK)
  pause(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @Param('executionId', ParseUUIDPipe) executionId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.executions.pause(
      organizationId,
      workflowId,
      executionId,
      user.id,
    );
  }

  @Post(':executionId/resume')
  @OrganizationRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN)
  @ApiOperationDoc(
    'Resume a paused workflow execution',
    'Requires OWNER or ADMIN. Resumes dispatch and claims, clears deferred pause outbox work, and releases dependents that completed while paused. Resuming a non-paused execution returns 409.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiUuidParam('workflowId', 'Workflow identifier.')
  @ApiUuidParam('executionId', 'Workflow execution identifier.')
  @ApiEnvelopeResponse({
    status: 200,
    description: 'Execution resumed.',
    model: ExecutionControlDto,
  })
  @ApiStandardErrors(400, 401, 403, 404, 429)
  @ApiStandardErrors(409)
  @HttpCode(HttpStatus.OK)
  resume(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @Param('executionId', ParseUUIDPipe) executionId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.executions.resume(
      organizationId,
      workflowId,
      executionId,
      user.id,
    );
  }

  @Post(':executionId/cancel')
  @OrganizationRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN)
  @ApiOperationDoc(
    'Cancel a workflow execution',
    'Requires OWNER or ADMIN. Transitions active executions to CANCELLING, cancels queued/blocked/waiting tasks, and lets active attempts finish before finalising CANCELLED. Repeating cancel is idempotent for CANCELLING/CANCELLED; completed/failed executions return 409.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiUuidParam('workflowId', 'Workflow identifier.')
  @ApiUuidParam('executionId', 'Workflow execution identifier.')
  @ApiEnvelopeResponse({
    status: 200,
    description: 'Execution cancelling or cancelled.',
    model: ExecutionControlDto,
  })
  @ApiStandardErrors(400, 401, 403, 404, 429)
  @ApiStandardErrors(409)
  @HttpCode(HttpStatus.OK)
  cancel(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @Param('executionId', ParseUUIDPipe) executionId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.executions.cancel(
      organizationId,
      workflowId,
      executionId,
      user.id,
    );
  }

  @Get(':executionId')
  @ApiOperationDoc(
    'Get execution details',
    'Returns the tenant-scoped execution read model with approvals, task executions (including safe worker/lease fields and attempts), and outbox rows. The secret lease token is never included.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiUuidParam('workflowId', 'Workflow identifier.')
  @ApiUuidParam('executionId', 'Workflow execution identifier.')
  @ApiEnvelopeResponse({
    status: 200,
    description: 'Execution detail.',
    model: ExecutionDetailDto,
  })
  @ApiStandardErrors(400, 401, 403, 404, 429)
  get(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @Param('executionId', ParseUUIDPipe) executionId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.executions.get(
      organizationId,
      workflowId,
      executionId,
      user.id,
    );
  }

  @Get(':executionId/summary')
  @ApiOperationDoc(
    'Get execution inspection summary',
    'Returns aggregate counts for task statuses, retries, skips, attempts, and approvals without loading full payloads.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiUuidParam('workflowId', 'Workflow identifier.')
  @ApiUuidParam('executionId', 'Workflow execution identifier.')
  @ApiEnvelopeResponse({
    status: 200,
    description: 'Execution summary.',
    model: ExecutionSummaryDto,
  })
  @ApiStandardErrors(400, 401, 403, 404, 429)
  summary(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @Param('executionId', ParseUUIDPipe) executionId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.executions.summary(
      organizationId,
      workflowId,
      executionId,
      user.id,
    );
  }

  @Get(':executionId/tasks')
  @ApiOperationDoc(
    'List execution tasks with safe worker and lease status',
    'Returns a paginated task execution list with optional status filter and flattened safe worker/lease inspection fields. Lease tokens are never exposed.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiUuidParam('workflowId', 'Workflow identifier.')
  @ApiUuidParam('executionId', 'Workflow execution identifier.')
  @ApiEnvelopeResponse({
    status: 200,
    description: 'Paginated task executions.',
    schema: pageSchema(schemaRef(ExecutionTaskInspectionDto), {
      page: 1,
      limit: 50,
      total: 5,
    }),
  })
  @ApiStandardErrors(400, 401, 403, 404, 429)
  tasks(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @Param('executionId', ParseUUIDPipe) executionId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ListExecutionTasksDto,
  ) {
    return this.executions.listTasks(
      organizationId,
      workflowId,
      executionId,
      user.id,
      query,
    );
  }

  @Get(':executionId/tasks/:taskExecutionId/attempts')
  @ApiOperationDoc(
    'List attempts and retry state for an execution task',
    'Returns one task execution with ordered attempts and remaining retry information. Task executions from another execution or tenant return 404.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiUuidParam('workflowId', 'Workflow identifier.')
  @ApiUuidParam('executionId', 'Workflow execution identifier.')
  @ApiUuidParam('taskExecutionId', 'Task execution identifier.')
  @ApiEnvelopeResponse({
    status: 200,
    description: 'Task attempts and retry status.',
    model: ExecutionTaskAttemptsDto,
  })
  @ApiStandardErrors(400, 401, 403, 404, 429)
  taskAttempts(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @Param('executionId', ParseUUIDPipe) executionId: string,
    @Param('taskExecutionId', ParseUUIDPipe) taskExecutionId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.executions.listTaskAttempts(
      organizationId,
      workflowId,
      executionId,
      taskExecutionId,
      user.id,
    );
  }

  @Get(':executionId/branches')
  @ApiOperationDoc(
    'Inspect execution branches and skipped tasks',
    'Returns branch dependency edges, task statuses, and skipped task reasons derived from execution history.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiUuidParam('workflowId', 'Workflow identifier.')
  @ApiUuidParam('executionId', 'Workflow execution identifier.')
  @ApiEnvelopeResponse({
    status: 200,
    description: 'Branch and skip inspection.',
    model: ExecutionBranchesDto,
  })
  @ApiStandardErrors(400, 401, 403, 404, 429)
  branches(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @Param('executionId', ParseUUIDPipe) executionId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.executions.branches(
      organizationId,
      workflowId,
      executionId,
      user.id,
    );
  }

  @Get(':executionId/events')
  @ApiOperationDoc(
    'List paginated execution history events',
    'Supports page/limit offset pagination or keyset cursor continuation with asc/desc ordering. Event payloads are sanitized before serialization. Cursors must belong to the same execution; unknown cursors return 404 and malformed cursors return 400.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiUuidParam('workflowId', 'Workflow identifier.')
  @ApiUuidParam('executionId', 'Workflow execution identifier.')
  @ApiEnvelopeResponse({
    status: 200,
    description: 'Execution event page with cursor metadata.',
    model: ExecutionEventsPageDto,
  })
  @ApiStandardErrors(400, 401, 403, 404, 429)
  events(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @Param('executionId', ParseUUIDPipe) executionId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ListExecutionEventsDto,
  ) {
    return this.executions.listEvents(
      organizationId,
      workflowId,
      executionId,
      user.id,
      query,
    );
  }
}
