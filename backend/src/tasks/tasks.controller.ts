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
import { CurrentUser } from '../auth/current-user.decorator.js';
import { AccessTokenGuard } from '../auth/guards/access-token.guard.js';
import type { AuthenticatedUser } from '../auth/types/authenticated-user.js';
import { OrganizationRole } from '../generated/prisma/client.js';
import { OrganizationRoles } from '../organizations/decorators/organization-membership.decorator.js';
import { OrganizationMembershipGuard } from '../organizations/guards/organization-membership.guard.js';
import { CreateTaskDto } from './dto/create-task.dto.js';
import { ListTasksDto } from './dto/list-tasks.dto.js';
import { UpdateTaskDto } from './dto/update-task.dto.js';
import { TasksService } from './tasks.service.js';

@Controller(
  'organizations/:organizationId/workflows/:workflowId/versions/:versionId/tasks',
)
@UseGuards(AccessTokenGuard, OrganizationMembershipGuard)
export class TasksController {
  constructor(private readonly tasks: TasksService) {}

  @Post()
  @OrganizationRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN)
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
