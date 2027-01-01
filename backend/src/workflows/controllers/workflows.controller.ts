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
import { ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../auth/decorators/current-user.decorator.js';
import { AccessTokenGuard } from '../../auth/guards/access-token.guard.js';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import { OrganizationRole } from '../../generated/prisma/client.js';
import { OrganizationRoles } from '../../organizations/decorators/organization-membership.decorator.js';
import { OrganizationMembershipGuard } from '../../organizations/guards/organization-membership.guard.js';
import { CreateWorkflowDto } from '../dto/create-workflow.dto.js';
import { ListWorkflowsDto } from '../dto/list-workflows.dto.js';
import { UpdateWorkflowDto } from '../dto/update-workflow.dto.js';
import { WorkflowsService } from '../services/workflows.service.js';
import {
  ApiEnvelopeResponse,
  ApiOperationDoc,
  ApiSessionCookie,
  ApiStandardErrors,
  ApiUuidParam,
} from '../../openapi/decorators.js';
import {
  WorkflowDto,
  WorkflowVersionCopyDto,
  WorkflowVersionDto,
  pageSchema,
  schemaRef,
} from '../../openapi/schemas/index.js';

@ApiTags('workflows')
@ApiSessionCookie()
@Controller('organizations/:organizationId/workflows')
@UseGuards(AccessTokenGuard, OrganizationMembershipGuard)
export class WorkflowsController {
  constructor(private readonly workflows: WorkflowsService) {}

  @Post()
  @OrganizationRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN)
  @ApiOperationDoc(
    'Create a workflow',
    'Creates workflow metadata plus initial DRAFT version 1. Requires OWNER or ADMIN membership.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiEnvelopeResponse({
    status: 201,
    description: 'Workflow created with initial DRAFT version.',
    model: WorkflowDto,
    example: {
      id: '0ffaf9ae-ea3c-49cf-9cfa-770b4051d7b2',
      organizationId: '590fcdd7-6e9a-4f7c-94ca-0764d1ed14bb',
      name: 'Order Processing',
      description: 'Processes incoming customer orders.',
      createdAt: '2026-12-30T12:00:00.000Z',
      updatedAt: '2026-12-30T12:00:00.000Z',
      archivedAt: null,
      initialVersion: {
        id: '74e4f07c-0df7-4fb1-afcc-8b85568f4e22',
        versionNumber: 1,
        status: 'DRAFT',
        createdAt: '2026-12-30T12:00:00.000Z',
      },
    },
  })
  @ApiStandardErrors(400, 401, 403, 404, 429)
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
  @ApiOperationDoc(
    'Create a new draft version',
    'Copies the latest version tasks and dependencies into a new DRAFT version. Published versions remain immutable. Archived workflows conflict with 409.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiUuidParam('workflowId', 'Workflow identifier.')
  @ApiEnvelopeResponse({
    status: 201,
    description: 'New DRAFT version copied from the latest version.',
    model: WorkflowVersionCopyDto,
  })
  @ApiStandardErrors(400, 401, 403, 404, 409, 429)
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
  @ApiOperationDoc(
    'Publish a draft version',
    'Validates every task definition and the dependency DAG, rejects cycles and invalid edges with 422, and atomically transitions the DRAFT version to PUBLISHED with publishedAt.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiUuidParam('workflowId', 'Workflow identifier.')
  @ApiUuidParam('versionId', 'Workflow version identifier.')
  @ApiEnvelopeResponse({
    status: 200,
    description: 'Workflow version published.',
    model: WorkflowVersionDto,
  })
  @ApiStandardErrors(400, 401, 403, 404, 409, 422, 429)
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
  @ApiOperationDoc(
    'List active workflows',
    'Lists non-archived workflows in the organization with page/limit pagination and optional case-insensitive name search.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiEnvelopeResponse({
    status: 200,
    description: 'Paginated workflow list.',
    schema: pageSchema(schemaRef(WorkflowDto), {
      page: 1,
      limit: 20,
      total: 2,
    }),
  })
  @ApiStandardErrors(400, 401, 403, 404, 429)
  list(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Query() query: ListWorkflowsDto,
  ) {
    return this.workflows.list(organizationId, user.id, query);
  }

  @Get(':workflowId')
  @ApiOperationDoc(
    'Get workflow details',
    'Returns workflow metadata, latest version summary, and version count.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiUuidParam('workflowId', 'Workflow identifier.')
  @ApiEnvelopeResponse({
    status: 200,
    description: 'Workflow details.',
    model: WorkflowDto,
  })
  @ApiStandardErrors(400, 401, 403, 404, 429)
  get(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.workflows.get(organizationId, workflowId, user.id);
  }

  @Get(':workflowId/versions/:versionId')
  @ApiOperationDoc(
    'Get an exact workflow version',
    'Returns metadata for one workflow version scoped to the workflow and organization.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiUuidParam('workflowId', 'Workflow identifier.')
  @ApiUuidParam('versionId', 'Workflow version identifier.')
  @ApiEnvelopeResponse({
    status: 200,
    description: 'Workflow version metadata.',
    model: WorkflowVersionDto,
  })
  @ApiStandardErrors(400, 401, 403, 404, 429)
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
  @ApiOperationDoc(
    'Update workflow metadata',
    'Updates non-archived workflow name and/or description. Archived workflows return 409.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiUuidParam('workflowId', 'Workflow identifier.')
  @ApiEnvelopeResponse({
    status: 200,
    description: 'Workflow updated.',
    model: WorkflowDto,
  })
  @ApiStandardErrors(400, 401, 403, 404, 409, 429)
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
  @ApiOperationDoc(
    'Archive a workflow',
    'Sets archivedAt on the workflow. Repeating archive on an already archived workflow is idempotent and returns the archived workflow. Archived workflows cannot start executions or be edited.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiUuidParam('workflowId', 'Workflow identifier.')
  @ApiEnvelopeResponse({
    status: 200,
    description: 'Workflow archived (idempotent when already archived).',
    model: WorkflowDto,
  })
  @ApiStandardErrors(400, 401, 403, 404, 429)
  @HttpCode(HttpStatus.OK)
  archive(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.workflows.archive(organizationId, workflowId, user.id);
  }
}
