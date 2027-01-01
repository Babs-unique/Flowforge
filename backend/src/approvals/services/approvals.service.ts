import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  ApprovalStatus,
  OrganizationRole,
  Prisma,
  TaskExecutionStatus,
  WorkflowExecutionStatus,
} from '../../generated/prisma/client.js';
import { PrismaService } from '../../prisma/services/prisma.service.js';
import { appendWorkflowEvent } from '../../observability/audit/audit.js';
import { getObservabilityContext } from '../../observability/context/context.js';
import { recordTaskTransition } from '../../observability/metrics/metrics.js';
import type { DecideApprovalDto } from '../dto/decide-approval.dto.js';
import type { ListApprovalsDto } from '../dto/list-approvals.dto.js';

const DECISION_ROLES: OrganizationRole[] = [
  OrganizationRole.OWNER,
  OrganizationRole.ADMIN,
];

const APPROVAL_SELECT = {
  id: true,
  workflowExecutionId: true,
  taskExecutionId: true,
  status: true,
  decidedByUserId: true,
  decidedAt: true,
  decisionComment: true,
  createdAt: true,
  updatedAt: true,
  taskExecution: {
    select: {
      taskDefinitionId: true,
      status: true,
      taskDefinition: {
        select: { taskKey: true, name: true, handlerKey: true },
      },
    },
  },
} satisfies Prisma.ApprovalRequestSelect;

@Injectable()
export class ApprovalsService {
  private readonly logger = new Logger(ApprovalsService.name);

  constructor(private readonly prisma: PrismaService) {}

  async list(
    organizationId: string,
    workflowId: string,
    executionId: string,
    userId: string,
    query: ListApprovalsDto,
  ) {
    await this.requireMembership(this.prisma, organizationId, userId);
    await this.requireScopedExecution(
      this.prisma,
      organizationId,
      workflowId,
      executionId,
    );

    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const where: Prisma.ApprovalRequestWhereInput = {
      workflowExecutionId: executionId,
      ...(query.status !== undefined ? { status: query.status } : {}),
    };
    const [data, total] = await Promise.all([
      this.prisma.approvalRequest.findMany({
        where,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
        select: APPROVAL_SELECT,
      }),
      this.prisma.approvalRequest.count({ where }),
    ]);

    return {
      data,
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    };
  }

  async approve(
    organizationId: string,
    workflowId: string,
    executionId: string,
    approvalId: string,
    userId: string,
    dto: DecideApprovalDto,
  ) {
    return this.decide(
      organizationId,
      workflowId,
      executionId,
      approvalId,
      userId,
      ApprovalStatus.APPROVED,
      dto,
    );
  }

  async reject(
    organizationId: string,
    workflowId: string,
    executionId: string,
    approvalId: string,
    userId: string,
    dto: DecideApprovalDto,
  ) {
    return this.decide(
      organizationId,
      workflowId,
      executionId,
      approvalId,
      userId,
      ApprovalStatus.REJECTED,
      dto,
    );
  }

  private async decide(
    organizationId: string,
    workflowId: string,
    executionId: string,
    approvalId: string,
    userId: string,
    decision: ApprovalStatus,
    dto: DecideApprovalDto,
  ) {
    return this.prisma.$transaction(async (transaction) => {
      await this.requireDecisionRole(transaction, organizationId, userId);
      const rows = await transaction.$queryRaw<
        {
          id: string;
          status: WorkflowExecutionStatus;
          correlationId?: string | null;
          traceId?: string | null;
        }[]
      >`
        SELECT
          we."id" AS "id",
          we."status"::text AS "status",
          we."correlationId" AS "correlationId",
          we."traceId" AS "traceId"
        FROM "WorkflowExecution" we
        INNER JOIN "WorkflowVersion" wv
          ON wv."id" = we."workflowVersionId"
         AND wv."organizationId" = we."organizationId"
        WHERE we."id" = ${executionId}::uuid
          AND we."organizationId" = ${organizationId}::uuid
          AND wv."workflowId" = ${workflowId}::uuid
        FOR UPDATE OF we
      `;
      const execution = rows[0];
      if (!execution) {
        throw new NotFoundException('Workflow execution not found');
      }

      const approval = await transaction.approvalRequest.findFirst({
        where: { id: approvalId, workflowExecutionId: executionId },
        select: {
          id: true,
          status: true,
          taskExecutionId: true,
          taskExecution: { select: { status: true } },
        },
      });
      if (!approval) {
        throw new NotFoundException('Approval request not found');
      }

      if (approval.status !== ApprovalStatus.PENDING) {
        if (approval.status === decision) {
          return transaction.approvalRequest.findUniqueOrThrow({
            where: { id: approval.id },
            select: APPROVAL_SELECT,
          });
        }
        throw new ConflictException(
          'Approval request has already been decided',
        );
      }

      if (
        execution.status !== WorkflowExecutionStatus.RUNNING &&
        execution.status !== WorkflowExecutionStatus.PAUSED
      ) {
        throw new ConflictException(
          'Workflow execution is not accepting approval decisions',
        );
      }
      if (
        approval.taskExecution.status !== TaskExecutionStatus.WAITING_APPROVAL
      ) {
        throw new ConflictException(
          'Approval task is no longer waiting for a decision',
        );
      }

      const decidedAt = new Date();
      const comment = dto.comment?.trim() ? dto.comment.trim() : null;
      const decisionUpdate = await transaction.approvalRequest.updateMany({
        where: { id: approval.id, status: ApprovalStatus.PENDING },
        data: {
          status: decision,
          decidedByUserId: userId,
          decidedAt,
          decisionComment: comment,
        },
      });
      if (decisionUpdate.count !== 1) {
        const current = await transaction.approvalRequest.findUniqueOrThrow({
          where: { id: approval.id },
          select: { status: true },
        });
        if (current.status === decision) {
          return transaction.approvalRequest.findUniqueOrThrow({
            where: { id: approval.id },
            select: APPROVAL_SELECT,
          });
        }
        throw new ConflictException(
          'Approval request has already been decided',
        );
      }

      const taskUpdate =
        decision === ApprovalStatus.APPROVED
          ? await transaction.taskExecution.updateMany({
              where: {
                id: approval.taskExecutionId,
                status: TaskExecutionStatus.WAITING_APPROVAL,
              },
              data: {
                status: TaskExecutionStatus.COMPLETED,
                result: {
                  approvalId: approval.id,
                  decision,
                  decidedByUserId: userId,
                  decidedAt: decidedAt.toISOString(),
                  decisionComment: comment,
                } as Prisma.InputJsonObject,
                error: Prisma.DbNull,
                nextRetryAt: null,
                completedAt: decidedAt,
              },
            })
          : await transaction.taskExecution.updateMany({
              where: {
                id: approval.taskExecutionId,
                status: TaskExecutionStatus.WAITING_APPROVAL,
              },
              data: {
                status: TaskExecutionStatus.FAILED,
                error: {
                  name: 'ApprovalRejectedError',
                  message: 'Approval request was rejected',
                  category: 'handler',
                  retryable: false,
                  code: 'APPROVAL_REJECTED',
                  approvalId: approval.id,
                  decidedByUserId: userId,
                  decidedAt: decidedAt.toISOString(),
                } as Prisma.InputJsonObject,
                nextRetryAt: null,
                completedAt: decidedAt,
              },
            });
      if (taskUpdate.count !== 1) {
        throw new ConflictException(
          'Approval task is no longer waiting for a decision',
        );
      }

      const context = getObservabilityContext();
      const correlationId = execution.correlationId ?? context?.correlationId;
      const traceId = execution.traceId ?? context?.traceId;
      const approved = decision === ApprovalStatus.APPROVED;
      await appendWorkflowEvent(transaction, {
        workflowExecutionId: executionId,
        taskExecutionId: approval.taskExecutionId,
        eventType: approved ? 'approval.approved' : 'approval.rejected',
        payload: {
          approvalId: approval.id,
          decision,
          decidedByUserId: userId,
          decidedAt: decidedAt.toISOString(),
          ...(correlationId ? { correlationId } : {}),
          ...(traceId ? { traceId } : {}),
        },
        occurredAt: decidedAt,
      });
      recordTaskTransition(
        approved ? 'approval_approved' : 'approval_rejected',
      );
      this.logger.log(
        JSON.stringify({
          event: approved ? 'approval.approved' : 'approval.rejected',
          workflowExecutionId: executionId,
          taskExecutionId: approval.taskExecutionId,
          approvalId: approval.id,
          decidedByUserId: userId,
          ...(correlationId ? { correlationId } : {}),
          ...(traceId ? { traceId } : {}),
        }),
      );

      return transaction.approvalRequest.findUniqueOrThrow({
        where: { id: approval.id },
        select: APPROVAL_SELECT,
      });
    });
  }

  private async requireMembership(
    client: Prisma.TransactionClient | PrismaService,
    organizationId: string,
    userId: string,
  ) {
    const membership = await client.organizationMember.findUnique({
      where: { userId_organizationId: { userId, organizationId } },
      select: { role: true },
    });
    if (!membership) {
      throw new NotFoundException('Organization not found');
    }
    return membership;
  }

  private async requireDecisionRole(
    transaction: Prisma.TransactionClient,
    organizationId: string,
    userId: string,
  ): Promise<void> {
    const membership = await this.requireMembership(
      transaction,
      organizationId,
      userId,
    );
    if (!DECISION_ROLES.includes(membership.role)) {
      throw new ForbiddenException(
        'You do not have permission to decide approval requests',
      );
    }
  }

  private async requireScopedExecution(
    client: Prisma.TransactionClient | PrismaService,
    organizationId: string,
    workflowId: string,
    executionId: string,
  ): Promise<void> {
    const execution = await client.workflowExecution.findFirst({
      where: {
        id: executionId,
        organizationId,
        workflowVersion: { workflowId },
      },
      select: { id: true },
    });
    if (!execution) {
      throw new NotFoundException('Workflow execution not found');
    }
  }
}
