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
  ApprovalDto,
  pageSchema,
  schemaRef,
} from '../../openapi/schemas/index.js';
import { OrganizationRoles } from '../../organizations/decorators/organization-membership.decorator.js';
import { OrganizationMembershipGuard } from '../../organizations/guards/organization-membership.guard.js';
import { ApprovalsService } from '../services/approvals.service.js';
import { DecideApprovalDto } from '../dto/decide-approval.dto.js';
import { ListApprovalsDto } from '../dto/list-approvals.dto.js';

@ApiTags('approvals')
@ApiSessionCookie()
@Controller(
  'organizations/:organizationId/workflows/:workflowId/executions/:executionId/approvals',
)
@UseGuards(AccessTokenGuard, OrganizationMembershipGuard)
export class ApprovalsController {
  constructor(private readonly approvals: ApprovalsService) {}

  @Get()
  @ApiOperationDoc(
    'List approval requests for an execution',
    'Returns a paginated approval request list with optional status filter, ordered by creation time. Any organization member may read approval state.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiUuidParam('workflowId', 'Workflow identifier.')
  @ApiUuidParam('executionId', 'Workflow execution identifier.')
  @ApiEnvelopeResponse({
    status: 200,
    description: 'Paginated approval requests.',
    schema: pageSchema(schemaRef(ApprovalDto), {
      page: 1,
      limit: 20,
      total: 1,
    }),
  })
  @ApiStandardErrors(400, 401, 403, 404, 429)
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
  @ApiOperationDoc(
    'Approve a waiting approval request',
    'Requires OWNER or ADMIN. Marks the approval APPROVED, completes the waiting task, and releases downstream dependencies. Repeating approve on an already APPROVED request is idempotent; rejecting a decided request or deciding during an invalid execution state returns 409. The execution may be RUNNING or PAUSED.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiUuidParam('workflowId', 'Workflow identifier.')
  @ApiUuidParam('executionId', 'Workflow execution identifier.')
  @ApiUuidParam('approvalId', 'Approval request identifier.')
  @ApiEnvelopeResponse({
    status: 200,
    description: 'Approval request approved.',
    model: ApprovalDto,
  })
  @ApiStandardErrors(400, 401, 403, 404, 429)
  @ApiStandardErrors(409)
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
  @ApiOperationDoc(
    'Reject a waiting approval request',
    'Requires OWNER or ADMIN. Marks the approval REJECTED and fails the waiting task according to normal task failure semantics. Repeating reject on an already REJECTED request is idempotent; approving a decided request or deciding during an invalid execution state returns 409. The execution may be RUNNING or PAUSED.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiUuidParam('workflowId', 'Workflow identifier.')
  @ApiUuidParam('executionId', 'Workflow execution identifier.')
  @ApiUuidParam('approvalId', 'Approval request identifier.')
  @ApiEnvelopeResponse({
    status: 200,
    description: 'Approval request rejected.',
    model: ApprovalDto,
  })
  @ApiStandardErrors(400, 401, 403, 404, 429)
  @ApiStandardErrors(409)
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
