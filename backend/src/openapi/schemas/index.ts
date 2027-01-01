import { ErrorResponseDto } from './common.schemas.js';
import { PublicUserDto } from './auth.schemas.js';
import {
  MemberRoleResponseDto,
  OrganizationDto,
  OrganizationMemberDto,
} from './organization.schemas.js';
import {
  CopiedDependencyDto,
  TaskDefinitionDto,
  TaskDependencyDto,
  WorkflowDto,
  WorkflowVersionCopyDto,
  WorkflowVersionDto,
  WorkflowVersionSummaryDto,
} from './workflow.schemas.js';
import {
  ApprovalDto,
  ApprovalTaskReferenceDto,
  ExecutionBranchesDto,
  ExecutionControlDto,
  ExecutionCreatedDto,
  ExecutionDetailDto,
  ExecutionDetailTaskDto,
  ExecutionEventDto,
  ExecutionEventsPageDto,
  ExecutionLeaseDetailDto,
  ExecutionLeaseDto,
  ExecutionSummaryDto,
  ExecutionTaskAttemptsDto,
  ExecutionTaskDto,
  ExecutionTaskInspectionDto,
  OutboxDto,
  TaskAttemptDto,
  TaskReferenceDto,
} from './execution.schemas.js';
import {
  DependencyCheckDto,
  DependencyReportDto,
  LivenessDto,
  ReadinessDto,
} from './observability.schemas.js';

export const openApiModels = [
  ErrorResponseDto,
  PublicUserDto,
  OrganizationDto,
  OrganizationMemberDto,
  MemberRoleResponseDto,
  WorkflowVersionDto,
  WorkflowVersionSummaryDto,
  WorkflowDto,
  TaskDefinitionDto,
  TaskDependencyDto,
  CopiedDependencyDto,
  WorkflowVersionCopyDto,
  TaskReferenceDto,
  ApprovalTaskReferenceDto,
  ApprovalDto,
  OutboxDto,
  TaskAttemptDto,
  ExecutionTaskDto,
  ExecutionLeaseDetailDto,
  ExecutionLeaseDto,
  ExecutionTaskInspectionDto,
  ExecutionCreatedDto,
  ExecutionControlDto,
  ExecutionDetailDto,
  ExecutionDetailTaskDto,
  ExecutionSummaryDto,
  ExecutionTaskAttemptsDto,
  ExecutionBranchesDto,
  ExecutionEventDto,
  ExecutionEventsPageDto,
  DependencyCheckDto,
  DependencyReportDto,
  LivenessDto,
  ReadinessDto,
];

export * from './common.schemas.js';
export * from './auth.schemas.js';
export * from './organization.schemas.js';
export * from './workflow.schemas.js';
export * from './execution.schemas.js';
export * from './observability.schemas.js';
export * from './helpers.js';
