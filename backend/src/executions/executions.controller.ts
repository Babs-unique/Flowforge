import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { AccessTokenGuard } from '../auth/guards/access-token.guard.js';
import type { AuthenticatedUser } from '../auth/types/authenticated-user.js';
import { OrganizationMembershipGuard } from '../organizations/guards/organization-membership.guard.js';
import { OrganizationRole } from '../generated/prisma/client.js';
import { OrganizationRoles } from '../organizations/decorators/organization-membership.decorator.js';
import { CreateExecutionDto } from './dto/create-execution.dto.js';
import { ExecutionsService } from './executions.service.js';
import {
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';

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
  @ApiResponse({ status: 200, description: 'Execution cancelling or cancelled' })
  @ApiResponse({ status: 409, description: 'Execution already completed or failed' })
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
}
