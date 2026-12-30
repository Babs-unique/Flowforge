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
import { CurrentUser } from '../auth/current-user.decorator.js';
import { AccessTokenGuard } from '../auth/guards/access-token.guard.js';
import type { AuthenticatedUser } from '../auth/types/authenticated-user.js';
import { OrganizationMembershipGuard } from '../organizations/guards/organization-membership.guard.js';
import { OrganizationRole } from '../generated/prisma/client.js';
import { OrganizationRoles } from '../organizations/decorators/organization-membership.decorator.js';
import { CreateExecutionDto } from './dto/create-execution.dto.js';
import { ListExecutionEventsDto } from './dto/list-execution-events.dto.js';
import { ListExecutionTasksDto } from './dto/list-execution-tasks.dto.js';
import { ExecutionsService } from './executions.service.js';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';

@ApiTags('executions')
@Controller('organizations/:organizationId/workflows/:workflowId/executions')
@UseGuards(AccessTokenGuard, OrganizationMembershipGuard)
export class ExecutionsController {
  constructor(private readonly executions: ExecutionsService) {}

  @Post()
  @ApiOperation({ summary: 'Start a workflow execution' })
  @ApiResponse({ status: 201, description: 'Execution created' })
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
  @ApiOperation({ summary: 'Pause a running workflow execution' })
  @ApiResponse({ status: 200, description: 'Execution paused' })
  @ApiResponse({ status: 409, description: 'Execution is not running' })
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
  @ApiOperation({ summary: 'Resume a paused workflow execution' })
  @ApiResponse({ status: 200, description: 'Execution resumed' })
  @ApiResponse({ status: 409, description: 'Execution is not paused' })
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
  @ApiOperation({ summary: 'Cancel a workflow execution' })
  @ApiResponse({
    status: 200,
    description: 'Execution cancelling or cancelled',
  })
  @ApiResponse({
    status: 409,
    description: 'Execution already completed or failed',
  })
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
  @ApiOperation({ summary: 'Get execution details' })
  @ApiResponse({ status: 200, description: 'Execution details' })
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
  @ApiOperation({ summary: 'Get execution inspection summary' })
  @ApiResponse({ status: 200, description: 'Execution summary' })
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
  @ApiOperation({
    summary: 'List execution tasks with safe worker and lease status',
  })
  @ApiResponse({ status: 200, description: 'Execution task page' })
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
  @ApiOperation({
    summary: 'List attempts and retry state for an execution task',
  })
  @ApiResponse({ status: 200, description: 'Task attempts and retry status' })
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
  @ApiOperation({ summary: 'Inspect execution branches and skipped tasks' })
  @ApiResponse({ status: 200, description: 'Branch and skip inspection' })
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
  @ApiOperation({ summary: 'List paginated execution history events' })
  @ApiResponse({ status: 200, description: 'Execution event page' })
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
