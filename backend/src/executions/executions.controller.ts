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
import { CreateExecutionDto } from './dto/create-execution.dto.js';
import { ExecutionsService } from './executions.service.js';

@Controller('organizations/:organizationId/workflows/:workflowId/executions')
@UseGuards(AccessTokenGuard, OrganizationMembershipGuard)
export class ExecutionsController {
  constructor(private readonly executions: ExecutionsService) {}

  @Post()
  @HttpCode(HttpStatus.CREATED)
  create(
    @Param('organizationId', ParseUUIDPipe) organizationId: string,
    @Param('workflowId', ParseUUIDPipe) workflowId: string,
    @CurrentUser() user: AuthenticatedUser,
    @Body() dto: CreateExecutionDto,
  ) {
    return this.executions.create(organizationId, workflowId, user.id, dto);
  }

  @Get(':executionId')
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
