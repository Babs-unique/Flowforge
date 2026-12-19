import {
  Body,
  Controller,
  Delete,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { AccessTokenGuard } from '../auth/guards/access-token.guard.js';
import type { AuthenticatedUser } from '../auth/types/authenticated-user.js';
import { OrganizationRole } from '../generated/prisma/client.js';
import { OrganizationRoles } from '../organizations/decorators/organization-membership.decorator.js';
import { OrganizationMembershipGuard } from '../organizations/guards/organization-membership.guard.js';
import { CreateTaskDependencyDto } from './dto/create-task-dependency.dto.js';
import { UpdateTaskDependencyDto } from './dto/update-task-dependency.dto.js';
import { TasksService } from './tasks.service.js';

@Controller(
  'organizations/:organizationId/workflows/:workflowId/versions/:versionId/dependencies',
)
@UseGuards(AccessTokenGuard, OrganizationMembershipGuard)
export class TaskDependenciesController {
  constructor(private readonly tasks: TasksService) {}

  @Post()
  @OrganizationRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN)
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
