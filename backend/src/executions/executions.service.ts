import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  TaskExecutionStatus,
  WorkflowExecutionStatus,
  WorkflowVersionStatus,
} from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { CreateExecutionDto } from './dto/create-execution.dto.js';

@Injectable()
export class ExecutionsService {
  constructor(private readonly prisma: PrismaService) {}

  async create(
    organizationId: string,
    workflowId: string,
    userId: string,
    dto: CreateExecutionDto,
  ) {
    // Version selection, execution creation, task snapshots, and the creation
    // event commit together so each accepted request is durably schedulable.
    return this.prisma.$transaction(async (transaction) => {
      const membership = await transaction.organizationMember.findUnique({
        where: { userId_organizationId: { userId, organizationId } },
        select: { role: true },
      });
      if (!membership) {
        throw new NotFoundException('Organization not found');
      }

      const workflows = await transaction.$queryRaw<
        { id: string; archivedAt: Date | null }[]
      >`
        SELECT "id", "archivedAt"
        FROM "Workflow"
        WHERE "id" = ${workflowId}::uuid
          AND "organizationId" = ${organizationId}::uuid
        FOR UPDATE
      `;
      const workflow = workflows[0];
      if (!workflow) {
        throw new NotFoundException('Workflow not found');
      }
      if (workflow.archivedAt !== null) {
        throw new ConflictException(
          'Archived workflows cannot start new executions',
        );
      }

      // Pin to the latest published version inside this transaction; clients
      // cannot select a draft or race a concurrent publication.
      const version = await transaction.workflowVersion.findFirst({
        where: {
          workflowId,
          organizationId,
          status: WorkflowVersionStatus.PUBLISHED,
        },
        orderBy: { versionNumber: 'desc' },
        select: {
          id: true,
          taskDefinitions: {
            select: { id: true, maxAttempts: true },
          },
        },
      });
      if (!version) {
        throw new ConflictException(
          'Workflow has no published version to execute',
        );
      }

      const execution = await transaction.workflowExecution.create({
        data: {
          organizationId,
          workflowVersionId: version.id,
          status: WorkflowExecutionStatus.PENDING,
          ...(dto.input !== undefined ? { input: dto.input } : {}),
        },
        select: {
          id: true,
          organizationId: true,
          workflowVersionId: true,
          status: true,
          input: true,
          createdAt: true,
        },
      });

      if (version.taskDefinitions.length > 0) {
        await transaction.taskExecution.createMany({
          data: version.taskDefinitions.map((task) => ({
            workflowExecutionId: execution.id,
            workflowVersionId: version.id,
            taskDefinitionId: task.id,
            status: TaskExecutionStatus.BLOCKED,
            maxAttempts: task.maxAttempts,
          })),
        });
      }

      const taskExecutions = await transaction.taskExecution.findMany({
        where: {
          workflowExecutionId: execution.id,
          workflowVersionId: version.id,
        },
        orderBy: { taskDefinitionId: 'asc' },
      });

      await transaction.outbox.create({
        data: {
          eventType: 'workflow.execution.created',
          aggregateType: 'WorkflowExecution',
          aggregateId: execution.id,
          payload: {
            organizationId,
            workflowId,
            workflowVersionId: version.id,
            workflowExecutionId: execution.id,
          },
        },
      });

      return { ...execution, taskExecutions };
    });
  }
}
