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
import {
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { AccessTokenGuard } from '../auth/guards/access-token.guard.js';
import type { AuthenticatedUser } from '../auth/types/authenticated-user.js';
import { OrganizationRole } from '../generated/prisma/client.js';
import { OrganizationRoles } from '../organizations/decorators/organization-membership.decorator.js';
import { OrganizationMembershipGuard } from '../organizations/guards/organization-membership.guard.js';
import { ApprovalsService } from './approvals.service.js';
import { DecideApprovalDto } from './dto/decide-approval.dto.js';
import { ListApprovalsDto } from './dto/list-approvals.dto.js';

@ApiTags('approvals')
@Controller(
  'organizations/:organizationId/workflows/:workflowId/executions/:executionId/approvals',
)
@UseGuards(AccessTokenGuard, OrganizationMembershipGuard)
export class ApprovalsController {
  constructor(private readonly approvals: ApprovalsService) {}

  @Get()
  @ApiOperation({ summary: 'List approval requests for an execution' })
  @ApiResponse({ status: 200, description: 'Approval request page' })
  list(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @Param('executionId', ParseUUIDPipe) executionId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ListApprovalsDto,
  ) {
    return this.approvals.list(
      organizationId,
      workflowId,
      executionId,
      user.id,
      query,
    );
  }

  @Post(':approvalId/approve')
  @OrganizationRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN)
  @ApiOperation({ summary: 'Approve a waiting approval request' })
  @ApiResponse({ status: 200, description: 'Approval request approved' })
  @ApiResponse({ status: 409, description: 'Conflicting decision or state' })
  @HttpCode(HttpStatus.OK)
  approve(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @Param('executionId', ParseUUIDPipe) executionId: string,
    @Param('approvalId', ParseUUIDPipe) approvalId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: DecideApprovalDto,
  ) {
    return this.approvals.approve(
      organizationId,
      workflowId,
      executionId,
      approvalId,
      user.id,
      dto,
    );
  }

  @Post(':approvalId/reject')
  @OrganizationRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN)
  @ApiOperation({ summary: 'Reject a waiting approval request' })
  @ApiResponse({ status: 200, description: 'Approval request rejected' })
  @ApiResponse({ status: 409, description: 'Conflicting decision or state' })
  @HttpCode(HttpStatus.OK)
  reject(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @Param('executionId', ParseUUIDPipe) executionId: string,
    @Param('approvalId', ParseUUIDPipe) approvalId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: DecideApprovalDto,
  ) {
    return this.approvals.reject(
      organizationId,
      workflowId,
      executionId,
      approvalId,
      user.id,
      dto,
    );
  }
}
