import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { AccessTokenGuard } from '../auth/guards/access-token.guard.js';
import type { AuthenticatedUser } from '../auth/types/authenticated-user.js';
import { OrganizationRole } from '../generated/prisma/client.js';
import { OrganizationRoles } from '../organizations/decorators/organization-membership.decorator.js';
import { OrganizationMembershipGuard } from '../organizations/guards/organization-membership.guard.js';
import { CreateWorkflowDto } from './dto/create-workflow.dto.js';
import { ListWorkflowsDto } from './dto/list-workflows.dto.js';
import { UpdateWorkflowDto } from './dto/update-workflow.dto.js';
import { WorkflowsService } from './workflows.service.js';

@Controller('organizations/:organizationId/workflows')
@UseGuards(AccessTokenGuard, OrganizationMembershipGuard)
export class WorkflowsController {
  constructor(private readonly workflows: WorkflowsService) {}

  @Post()
  @OrganizationRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN)
  @HttpCode(HttpStatus.CREATED)
  create(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateWorkflowDto,
  ) {
    return this.workflows.create(organizationId, user.id, dto);
  }

  @Post(':workflowId/versions')
  @OrganizationRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN)
  @HttpCode(HttpStatus.CREATED)
  createVersion(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.workflows.createVersion(organizationId, workflowId, user.id);
  }

  @Post(':workflowId/versions/:versionId/publish')
  @OrganizationRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN)
  @HttpCode(HttpStatus.OK)
  publish(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.workflows.publish(
      organizationId,
      workflowId,
      versionId,
      user.id,
    );
  }

  @Get()
  list(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ListWorkflowsDto,
  ) {
    return this.workflows.list(organizationId, user.id, query);
  }

  @Get(':workflowId')
  get(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.workflows.get(organizationId, workflowId, user.id);
  }

  @Get(':workflowId/versions/:versionId')
  getVersion(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @Param('versionId', ParseUUIDPipe) versionId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.workflows.getVersion(
      organizationId,
      workflowId,
      versionId,
      user.id,
    );
  }

  @Patch(':workflowId')
  @OrganizationRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN)
  update(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateWorkflowDto,
  ) {
    return this.workflows.update(organizationId, workflowId, user.id, dto);
  }

  @Delete(':workflowId')
  @OrganizationRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN)
  @HttpCode(HttpStatus.OK)
  archive(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.workflows.archive(organizationId, workflowId, user.id);
  }
}
