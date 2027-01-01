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
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AccessTokenGuard } from '../../auth/guards/access-token.guard.js';
import { CurrentUser } from '../../auth/decorators/current-user.decorator.js';
import type { AuthenticatedUser } from '../../auth/types/authenticated-user.js';
import { OrganizationMembershipGuard } from '../guards/organization-membership.guard.js';
import { OrganizationRoles } from '../decorators/organization-membership.decorator.js';
import { OrganizationsService } from '../services/organizations.service.js';
import { CreateOrganizationDto } from '../dto/create-organization.dto.js';
import { UpdateOrganizationDto } from '../dto/update-organization.dto.js';
import { ChangeMemberRoleDto } from '../dto/change-member-role.dto.js';
import { OrganizationRole } from '../../generated/prisma/client.js';
import {
  ApiEmptyResponse,
  ApiEnvelopeResponse,
  ApiOperationDoc,
  ApiSessionCookie,
  ApiStandardErrors,
  ApiUuidParam,
} from '../../openapi/decorators.js';
import {
  MemberRoleResponseDto,
  OrganizationDto,
  OrganizationMemberDto,
} from '../../openapi/schemas/index.js';
import {
  ORGANIZATION_ID_EXAMPLE,
  UUID_EXAMPLE,
} from '../../openapi/openapi.constants.js';

@ApiTags('organizations')
@ApiSessionCookie()
@Controller('organizations')
@UseGuards(AccessTokenGuard)
export class OrganizationsController {
  constructor(private readonly organizations: OrganizationsService) {}

  @Post()
  @ApiOperationDoc(
    'Create an organization',
    'Creates an organization and makes the caller an OWNER. Slug is generated from the name when omitted. Duplicate slugs return 409.',
  )
  @ApiEnvelopeResponse({
    status: 201,
    description: 'Organization created with caller as OWNER.',
    model: OrganizationDto,
    example: {
      id: ORGANIZATION_ID_EXAMPLE,
      name: 'Acme Operations',
      slug: 'acme-operations',
      createdAt: '2026-12-30T12:00:00.000Z',
      updatedAt: '2026-12-30T12:00:00.000Z',
      role: 'OWNER',
    },
  })
  @ApiStandardErrors(400, 401, 403, 409, 429)
  @HttpCode(HttpStatus.CREATED)
  create(
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateOrganizationDto,
  ) {
    return this.organizations.create(user.id, dto);
  }

  @Get()
  @ApiOperationDoc(
    'List organizations for the current user',
    'Returns organizations where the authenticated user has an active membership, including the caller role.',
  )
  @ApiEnvelopeResponse({
    status: 200,
    description: 'Organizations visible to the current user.',
    model: OrganizationDto,
    isArray: true,
    example: [
      {
        id: ORGANIZATION_ID_EXAMPLE,
        name: 'Acme Operations',
        slug: 'acme-operations',
        createdAt: '2026-12-30T12:00:00.000Z',
        updatedAt: '2026-12-30T12:00:00.000Z',
        role: 'OWNER',
      },
    ],
  })
  @ApiStandardErrors(401, 403, 429)
  list(@CurrentUser() user: AuthenticatedUser) {
    return this.organizations.list(user.id);
  }

  @Get(':organizationId')
  @UseGuards(OrganizationMembershipGuard)
  @ApiOperationDoc(
    'Get an organization',
    'Returns organization metadata and the caller role. Non-members receive 404.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiEnvelopeResponse({
    status: 200,
    description: 'Organization details.',
    model: OrganizationDto,
  })
  @ApiStandardErrors(400, 401, 403, 404, 429)
  get(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.organizations.get(organizationId, user.id);
  }

  @Patch(':organizationId')
  @OrganizationRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN)
  @UseGuards(OrganizationMembershipGuard)
  @ApiOperationDoc(
    'Update an organization',
    'Updates name and/or slug. Requires OWNER or ADMIN membership.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiEnvelopeResponse({
    status: 200,
    description: 'Organization updated.',
    model: OrganizationDto,
  })
  @ApiStandardErrors(400, 401, 403, 404, 409, 429)
  update(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: UpdateOrganizationDto,
  ) {
    return this.organizations.update(organizationId, user.id, dto);
  }

  @Get(':organizationId/members')
  @UseGuards(OrganizationMembershipGuard)
  @ApiOperationDoc(
    'List organization members',
    'Returns memberships with public user profile fields. Visible to any member of the organization.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiEnvelopeResponse({
    status: 200,
    description: 'Organization members.',
    model: OrganizationMemberDto,
    isArray: true,
    example: [
      {
        id: 'a2b3c4d5-e6f7-4a8b-9c0d-1e2f3a4b5c6d',
        role: 'OWNER',
        createdAt: '2026-12-30T12:00:00.000Z',
        updatedAt: '2026-12-30T12:00:00.000Z',
        user: {
          id: '0d8f1f9a-6b8e-4c7f-9a1d-2b3c4d5e6f70',
          email: 'owner@example.test',
          name: 'Owner Example',
        },
      },
    ],
  })
  @ApiStandardErrors(400, 401, 403, 404, 429)
  listMembers(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.organizations.listMembers(organizationId, user.id);
  }

  @Patch(':organizationId/members/:memberId/role')
  @OrganizationRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN)
  @UseGuards(OrganizationMembershipGuard)
  @ApiOperationDoc(
    'Change an organization member role',
    'OWNER can assign OWNER/ADMIN/MEMBER. ADMIN can only manage MEMBER/ADMIN targets and assign MEMBER or ADMIN. The final OWNER cannot be demoted (400). Uses a serializable transaction to protect the owner invariant.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiUuidParam('memberId', 'Organization membership identifier.')
  @ApiEnvelopeResponse({
    status: 200,
    description: 'Member role updated.',
    model: MemberRoleResponseDto,
  })
  @ApiStandardErrors(400, 401, 403, 404, 409, 429)
  changeRole(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('memberId', ParseUUIDPipe) memberId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: ChangeMemberRoleDto,
  ) {
    return this.organizations.changeRole(
      organizationId,
      memberId,
      user.id,
      dto.role,
    );
  }

  @Delete(':organizationId/members/me')
  @UseGuards(OrganizationMembershipGuard)
  @ApiOperationDoc(
    'Leave an organization',
    'Removes the caller membership. The final OWNER must transfer ownership first (400).',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiEmptyResponse(204, 'Left the organization.')
  @ApiStandardErrors(400, 401, 403, 404, 429)
  @HttpCode(HttpStatus.NO_CONTENT)
  leave(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    return this.organizations.leave(organizationId, user.id);
  }

  @Delete(':organizationId/members/:memberId')
  @OrganizationRoles(OrganizationRole.OWNER, OrganizationRole.ADMIN)
  @UseGuards(OrganizationMembershipGuard)
  @ApiOperationDoc(
    'Remove an organization member',
    'Removes another member. OWNER can remove any non-self member while preserving at least one OWNER; ADMIN can remove MEMBERs only. Use the leave endpoint to remove yourself.',
  )
  @ApiUuidParam('organizationId', 'Organization identifier.')
  @ApiUuidParam('memberId', 'Organization membership identifier.')
  @ApiEmptyResponse(204, 'Member removed.')
  @ApiStandardErrors(400, 401, 403, 404, 429)
  @HttpCode(HttpStatus.NO_CONTENT)
  removeMember(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('memberId', ParseUUIDPipe) memberId: string,
    @CurrentUser() user: AuthenticatedUser,
  ): Promise<void> {
    return this.organizations.removeMember(organizationId, memberId, user.id);
  }
}

// Keep the shared UUID example exported for tests that inspect generated docs.
export const ORGANIZATION_SWAGGER_UUID_EXAMPLE = UUID_EXAMPLE;
