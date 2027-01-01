import {
  Body,
  Controller,
  Delete,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  ParseUUIDPipe,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../auth/decorators/current-user.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/access-token.guard.js';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import { OrganizationRole } from '../../generated/prisma/client.js';
import { OrganizationRoles } from '../../organizations/decorators/organization-membership.decorator.js';
import { OrganizationMembershipGuard } from '../../organizations/guards/organization-membership.guard.js';
import { CreateTaskDependencyDto } from '../dto/create-task-dependency.dto.js';
import { UpdateTaskDependencyDto } from '../dto/update-task-dependency.dto.js';
import { TasksService } from '../services/tasks.service.js';
import {
  ApiEmptyResponse,
  ApiEnvelopeResponse,
  ApiOperationDoc,
  ApiSessionCookie,
  ApiStandardErrors,
  ApiUuidParam,
} from '../../openapi/decorators.js';
import { TaskDependencyDto } from '../../openapi/schemas/index.js';

@ApiTags('dependencies')
@ApiSessionCookie()
@Controller(
  'organizations/:organizationId/workflows/:workflowId/versions/:versionId/dependencies',
)
@UseGuards(AccessTokenGuard, OrganizationMembershipGuard)
export class TaskDependenciesController {
  constructor(private readonly tasks: TasksService) {}

  @Post()
  @OrganizationRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN)
  @ApiOperationDoc(
    'Create a task dependency in a draft version',
    'Adds a directed dependency edge between two tasks in the same DRAFT version. Self-dependencies return 400; duplicate edges return 409.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiUuidParam('workflowId', 'Workflow identifier.')
  @ApiUuidParam('versionId', 'Workflow version identifier.')
  @ApiEnvelopeResponse({
    status: 201,
    description: 'Task dependency created.',
    model: TaskDependencyDto,
  })
  @ApiStandardErrors(400, 401, 403, 404, 409, 429)
  @HttpCode(HttpStatus.CREATED)
  create(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateTaskDependencyDto,
  ) {
    return this.tasks.createDependency(
      organizationId,
      workflowId,
      versionId,
      user.id,
      dto,
    );
  }

  @Patch(':dependencyId')
  @OrganizationRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN)
  @ApiOperationDoc(
    'Update a task dependency in a draft version',
    'Updates the predecessor, dependent, and/or condition of a dependency in a DRAFT version. Both tasks must belong to the version.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiUuidParam('workflowId', 'Workflow identifier.')
  @ApiUuidParam('versionId', 'Workflow version identifier.')
  @ApiUuidParam('dependencyId', 'Task dependency identifier.')
  @ApiEnvelopeResponse({
    status: 200,
    description: 'Task dependency updated.',
    model: TaskDependencyDto,
  })
  @ApiStandardErrors(400, 401, 403, 404, 409, 429)
  update(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @Param('dependencyId', ParseUUIDPipe) dependencyId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateTaskDependencyDto,
  ) {
    return this.tasks.updateDependency(
      organizationId,
      workflowId,
      versionId,
      dependencyId,
      user.id,
      dto,
    );
  }

  @Delete(':dependencyId')
  @OrganizationRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN)
  @ApiOperationDoc(
    'Delete a task dependency from a draft version',
    'Deletes a dependency edge from a DRAFT workflow version.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiUuidParam('workflowId', 'Workflow identifier.')
  @ApiUuidParam('versionId', 'Workflow version identifier.')
  @ApiUuidParam('dependencyId', 'Task dependency identifier.')
  @ApiEmptyResponse(204, 'Task dependency deleted.')
  @ApiStandardErrors(400, 401, 403, 404, 409, 429)
  @HttpCode(HttpStatus.NO_CONTENT)
  delete(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @Param('dependencyId', ParseUUIDPipe) dependencyId: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    return this.tasks.deleteDependency(
      organizationId,
      workflowId,
      versionId,
      dependencyId,
      user.id,
    );
  }
}
