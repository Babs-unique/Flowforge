import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  ParseUUIDPipe,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../auth/decorators/current-user.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/access-token.guard.js';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import { OrganizationRole } from '../../generated/prisma/client.js';
import { OrganizationRoles } from '../../organizations/decorators/organization-membership.decorator.js';
import { OrganizationMembershipGuard } from '../../organizations/guards/organization-membership.guard.js';
import { CreateTaskDto } from '../dto/create-task.dto.js';
import { ListTasksDto } from '../dto/list-tasks.dto.js';
import { UpdateTaskDto } from '../dto/update-task.dto.js';
import { TasksService } from '../services/tasks.service.js';
import {
  ApiEmptyResponse,
  ApiEnvelopeResponse,
  ApiOperationDoc,
  ApiSessionCookie,
  ApiStandardErrors,
  ApiUuidParam,
} from '../../openapi/decorators.js';
import {
  TaskDefinitionDto,
  pageSchema,
  schemaRef,
} from '../../openapi/schemas/index.js';

@ApiTags('tasks')
@ApiSessionCookie()
@Controller(
  'organizations/:organizationId/workflows/:workflowId/versions/:versionId/tasks',
)
@UseGuards(AccessTokenGuard, OrganizationMembershipGuard)
export class TasksController {
  constructor(private readonly tasks: TasksService) {}

  @Post()
  @OrganizationRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN)
  @ApiOperationDoc(
    'Create a task definition in a draft version',
    'Adds a task definition to a DRAFT workflow version. Mutations against published or archived versions return 409. Duplicate task keys return 409.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiUuidParam('workflowId', 'Workflow identifier.')
  @ApiUuidParam('versionId', 'Workflow version identifier.')
  @ApiEnvelopeResponse({
    status: 201,
    description: 'Task definition created.',
    model: TaskDefinitionDto,
  })
  @ApiStandardErrors(400, 401, 403, 404, 409, 429)
  @HttpCode(HttpStatus.CREATED)
  create(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateTaskDto,
  ) {
    return this.tasks.create(
      organizationId,
      workflowId,
      versionId,
      user.id,
      dto,
    );
  }

  @Get()
  @ApiOperationDoc(
    'List task definitions in a version',
    'Returns task definitions for the exact workflow version, ordered by creation time, with page/limit pagination.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiUuidParam('workflowId', 'Workflow identifier.')
  @ApiUuidParam('versionId', 'Workflow version identifier.')
  @ApiEnvelopeResponse({
    status: 200,
    description: 'Paginated task definitions.',
    schema: pageSchema(schemaRef(TaskDefinitionDto), {
      page: 1,
      limit: 20,
      total: 2,
    }),
  })
  @ApiStandardErrors(400, 401, 403, 404, 429)
  list(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ListTasksDto,
  ) {
    return this.tasks.list(
      organizationId,
      workflowId,
      versionId,
      user.id,
      query,
    );
  }

  @Get(':taskId')
  @ApiOperationDoc(
    'Get a task definition',
    'Returns one task definition scoped to the workflow version.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiUuidParam('workflowId', 'Workflow identifier.')
  @ApiUuidParam('versionId', 'Workflow version identifier.')
  @ApiUuidParam('taskId', 'Task definition identifier.')
  @ApiEnvelopeResponse({
    status: 200,
    description: 'Task definition details.',
    model: TaskDefinitionDto,
  })
  @ApiStandardErrors(400, 401, 403, 404, 429)
  get(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.tasks.get(
      organizationId,
      workflowId,
      versionId,
      taskId,
      user.id,
    );
  }

  @Patch(':taskId')
  @OrganizationRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN)
  @ApiOperationDoc(
    'Update a task definition in a draft version',
    'Updates fields of a task definition in a DRAFT workflow version. Retry delay bounds are validated together. Duplicate task keys return 409.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiUuidParam('workflowId', 'Workflow identifier.')
  @ApiUuidParam('versionId', 'Workflow version identifier.')
  @ApiUuidParam('taskId', 'Task definition identifier.')
  @ApiEnvelopeResponse({
    status: 200,
    description: 'Task definition updated.',
    model: TaskDefinitionDto,
  })
  @ApiStandardErrors(400, 401, 403, 404, 409, 429)
  update(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateTaskDto,
  ) {
    return this.tasks.update(
      organizationId,
      workflowId,
      versionId,
      taskId,
      user.id,
      dto,
    );
  }

  @Delete(':taskId')
  @OrganizationRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN)
  @ApiOperationDoc(
    'Delete a task definition from a draft version',
    'Deletes an unreferenced task definition from a DRAFT version. Tasks referenced by dependencies or executions return 409.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiUuidParam('workflowId', 'Workflow identifier.')
  @ApiUuidParam('versionId', 'Workflow version identifier.')
  @ApiUuidParam('taskId', 'Task definition identifier.')
  @ApiEmptyResponse(204, 'Task definition deleted.')
  @ApiStandardErrors(400, 401, 403, 404, 409, 429)
  @HttpCode(HttpStatus.NO_CONTENT)
  remove(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @Param('taskId', ParseUUIDPipe) taskId: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    return this.tasks.delete(
      organizationId,
      workflowId,
      versionId,
      taskId,
      user.id,
    );
  }
}
