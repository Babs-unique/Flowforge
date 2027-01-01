import { randomUUID } from 'node:crypto';
import type { SuperTest, Test } from 'supertest';
import type { PrismaService } from '../../src/prisma/services/prisma.service.js';
import {
  OrganizationRole,
  WorkflowVersionStatus,
} from '../../src/generated/prisma/client.js';

export interface E2eUser {
  id: string;
  email: string;
  password: string;
  agent: SuperTest<Test>;
}

export const taskFixtures = {
  validate: {
    taskKey: 'validate-order',
    name: 'Validate Order',
    handlerKey: 'order.validate',
    configuration: { requireBilling: true },
    timeoutSeconds: 30,
    maxAttempts: 3,
    retryInitialDelaySeconds: 5,
    retryMaxDelaySeconds: 300,
    retryBackoffMultiplier: 2,
  },
  inventory: {
    taskKey: 'check-inventory',
    name: 'Check Inventory',
    handlerKey: 'inventory.check',
    configuration: { warehouse: 'primary' },
    timeoutSeconds: 60,
    maxAttempts: 4,
    retryInitialDelaySeconds: 10,
    retryMaxDelaySeconds: 120,
    retryBackoffMultiplier: 1.5,
  },
  payment: {
    taskKey: 'process-payment',
    name: 'Process Payment',
    handlerKey: 'payment.process',
    configuration: { currency: 'USD' },
  },
  invoice: {
    taskKey: 'send-invoice',
    name: 'Send Invoice',
    handlerKey: 'invoice.send',
    configuration: { format: 'pdf' },
  },
};

export async function addMembership(
  prisma: PrismaService,
  organizationId: string,
  userId: string,
  role: OrganizationRole,
) {
  return prisma.organizationMember.create({
    data: { organizationId, userId, role },
  });
}

export async function createWorkflowFixture(
  prisma: PrismaService,
  organizationId: string,
  options: {
    name?: string;
    status?: WorkflowVersionStatus;
    publishedAt?: Date;
  } = {},
) {
  const workflow = await prisma.workflow.create({
    data: {
      organizationId,
      name: options.name ?? `E2E Workflow ${randomUUID()}`,
      description: 'Realistic E2E workflow fixture',
    },
  });
  const version = await prisma.workflowVersion.create({
    data: {
      workflowId: workflow.id,
      organizationId,
      versionNumber: 1,
      status: options.status ?? WorkflowVersionStatus.DRAFT,
      ...(options.publishedAt ? { publishedAt: options.publishedAt } : {}),
    },
  });
  return { workflow, version };
}

export async function addDiamondTasks(
  prisma: PrismaService,
  versionId: string,
) {
  const tasks = await Promise.all([
    prisma.taskDefinition.create({
      data: { workflowVersionId: versionId, ...taskFixtures.validate },
    }),
    prisma.taskDefinition.create({
      data: { workflowVersionId: versionId, ...taskFixtures.inventory },
    }),
    prisma.taskDefinition.create({
      data: { workflowVersionId: versionId, ...taskFixtures.payment },
    }),
    prisma.taskDefinition.create({
      data: { workflowVersionId: versionId, ...taskFixtures.invoice },
    }),
  ]);
  const [validate, inventory, payment, invoice] = tasks;
  await prisma.taskDependency.createMany({
    data: [
      {
        workflowVersionId: versionId,
        predecessorTaskId: validate.id,
        dependentTaskId: inventory.id,
      },
      {
        workflowVersionId: versionId,
        predecessorTaskId: validate.id,
        dependentTaskId: payment.id,
      },
      {
        workflowVersionId: versionId,
        predecessorTaskId: inventory.id,
        dependentTaskId: invoice.id,
      },
      {
        workflowVersionId: versionId,
        predecessorTaskId: payment.id,
        dependentTaskId: invoice.id,
      },
    ],
  });
  return tasks;
}

export async function cleanupOrganizations(
  prisma: PrismaService,
  organizationIds: string[],
) {
  if (organizationIds.length === 0) {
    return;
  }

  await prisma.$transaction(async (transaction) => {
    const workflows = await transaction.workflow.findMany({
      where: { organizationId: { in: organizationIds } },
      select: { id: true },
    });
    const versions = await transaction.workflowVersion.findMany({
      where: { organizationId: { in: organizationIds } },
      select: { id: true },
    });
    const executions = await transaction.workflowExecution.findMany({
      where: { organizationId: { in: organizationIds } },
      select: { id: true },
    });
    const aggregateIds = [
      ...workflows.map(({ id }) => id),
      ...versions.map(({ id }) => id),
      ...executions.map(({ id }) => id),
    ];
    if (aggregateIds.length > 0) {
      await transaction.outbox.deleteMany({
        where: { aggregateId: { in: aggregateIds } },
      });
    }
    const versionIds = versions.map(({ id }) => id);
    const executionIds = executions.map(({ id }) => id);
    if (executionIds.length > 0) {
      await transaction.taskAttempt.deleteMany({
        where: {
          taskExecution: { workflowExecutionId: { in: executionIds } },
        },
      });
      await transaction.executionLease.deleteMany({
        where: {
          taskExecution: { workflowExecutionId: { in: executionIds } },
        },
      });
      await transaction.approvalRequest.deleteMany({
        where: { workflowExecutionId: { in: executionIds } },
      });
      await transaction.workflowEvent.deleteMany({
        where: { workflowExecutionId: { in: executionIds } },
      });
      await transaction.taskExecution.deleteMany({
        where: { workflowExecutionId: { in: executionIds } },
      });
      await transaction.workflowExecution.deleteMany({
        where: { id: { in: executionIds } },
      });
    }
    await transaction.taskDependency.deleteMany({
      where: { workflowVersionId: { in: versionIds } },
    });
    await transaction.taskDefinition.deleteMany({
      where: { workflowVersionId: { in: versionIds } },
    });
    await transaction.workflowVersion.deleteMany({
      where: { organizationId: { in: organizationIds } },
    });
    await transaction.workflow.deleteMany({
      where: { organizationId: { in: organizationIds } },
    });
    await transaction.organizationMember.deleteMany({
      where: { organizationId: { in: organizationIds } },
    });
    await transaction.organization.deleteMany({
      where: { id: { in: organizationIds } },
    });
  });
}

export async function cleanupUsers(prisma: PrismaService, userIds: string[]) {
  if (userIds.length === 0) {
    return;
  }

  await prisma.$transaction(async (transaction) => {
    await transaction.authSession.deleteMany({
      where: { userId: { in: userIds } },
    });
    await transaction.organizationMember.deleteMany({
      where: { userId: { in: userIds } },
    });
    await transaction.user.deleteMany({
      where: { id: { in: userIds } },
    });
  });
}
