import 'dotenv/config';
import { mkdir, writeFile } from 'node:fs/promises';
import argon2 from 'argon2';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  DependencyCondition,
  OrganizationRole,
  PrismaClient,
  WorkflowVersionStatus,
} from '../../src/generated/prisma/client.js';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error('DATABASE_URL is required');
}

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString }),
});

const PASSWORD = 'FlowForge123!';
const passwordHash = await argon2.hash(PASSWORD, {
  type: argon2.argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
});

async function main() {
  const ownerA = await prisma.user.upsert({
    where: { email: 'owner-a@example.test' },
    update: { name: 'Owner A', passwordHash },
    create: {
      email: 'owner-a@example.test',
      name: 'Owner A',
      passwordHash,
    },
  });
  const memberA = await prisma.user.upsert({
    where: { email: 'member-a@example.test' },
    update: { name: 'Member A', passwordHash },
    create: {
      email: 'member-a@example.test',
      name: 'Member A',
      passwordHash,
    },
  });
  const ownerB = await prisma.user.upsert({
    where: { email: 'owner-b@example.test' },
    update: { name: 'Owner B', passwordHash },
    create: {
      email: 'owner-b@example.test',
      name: 'Owner B',
      passwordHash,
    },
  });

  const users = { ownerA, memberA, ownerB };

  const orgA = await prisma.organization.upsert({
    where: { slug: 'acme-operations' },
    update: { name: 'Acme Operations' },
    create: { name: 'Acme Operations', slug: 'acme-operations' },
  });
  const orgB = await prisma.organization.upsert({
    where: { slug: 'globex-services' },
    update: { name: 'Globex Services' },
    create: { name: 'Globex Services', slug: 'globex-services' },
  });

  await prisma.organizationMember.upsert({
    where: {
      userId_organizationId: {
        userId: ownerA.id,
        organizationId: orgA.id,
      },
    },
    update: { role: OrganizationRole.OWNER },
    create: {
      userId: ownerA.id,
      organizationId: orgA.id,
      role: OrganizationRole.OWNER,
    },
  });
  await prisma.organizationMember.upsert({
    where: {
      userId_organizationId: {
        userId: memberA.id,
        organizationId: orgA.id,
      },
    },
    update: { role: OrganizationRole.MEMBER },
    create: {
      userId: memberA.id,
      organizationId: orgA.id,
      role: OrganizationRole.MEMBER,
    },
  });
  await prisma.organizationMember.upsert({
    where: {
      userId_organizationId: {
        userId: ownerB.id,
        organizationId: orgB.id,
      },
    },
    update: { role: OrganizationRole.OWNER },
    create: {
      userId: ownerB.id,
      organizationId: orgB.id,
      role: OrganizationRole.OWNER,
    },
  });
  await prisma.organizationMember.upsert({
    where: {
      userId_organizationId: {
        userId: ownerA.id,
        organizationId: orgB.id,
      },
    },
    update: { role: OrganizationRole.MEMBER },
    create: {
      userId: ownerA.id,
      organizationId: orgB.id,
      role: OrganizationRole.MEMBER,
    },
  });

  const workflowData = {};

  const orderWorkflow = await ensureWorkflow(
    orgA.id,
    'Order Processing',
    'Processes, validates, and fulfills customer orders.',
  );
  const orderV1 = await ensureVersion({
    workflow: orderWorkflow,
    organizationId: orgA.id,
    versionNumber: 1,
    status: WorkflowVersionStatus.PUBLISHED,
    publishedAt: new Date('2026-01-10T10:00:00.000Z'),
  });
  const orderV1Tasks = await ensureLinearTasks(orderV1);
  const orderV1Published = await publishVersion(
    orderV1,
    new Date('2026-01-10T10:00:00.000Z'),
  );

  const orderV2 = await ensureVersion({
    workflow: orderWorkflow,
    organizationId: orgA.id,
    versionNumber: 2,
    status: WorkflowVersionStatus.DRAFT,
  });
  const orderV2Tasks = await ensureDiamondTasks(orderV2);

  const orderV3 = await ensureVersion({
    workflow: orderWorkflow,
    organizationId: orgA.id,
    versionNumber: 3,
    status: WorkflowVersionStatus.PUBLISHED,
    publishedAt: new Date('2026-02-10T12:00:00.000Z'),
  });
  const orderV3Tasks = await ensureLinearTasks(orderV3);
  const orderV3Published = await publishVersion(
    orderV3,
    new Date('2026-02-10T12:00:00.000Z'),
  );
  const orderV4 = await ensureVersion({
    workflow: orderWorkflow,
    organizationId: orgA.id,
    versionNumber: 4,
    status: WorkflowVersionStatus.ARCHIVED,
  });

  workflowData.orderProcessing = {
    workflow: orderWorkflow,
    versions: {
      v1: orderV1Published,
      v2: orderV2,
      v3: orderV3Published,
      v4: orderV4,
    },
    tasks: { v1: orderV1Tasks, v2: orderV2Tasks, v3: orderV3Tasks },
  };

  const inventoryWorkflow = await ensureWorkflow(
    orgA.id,
    'Inventory Synchronization',
    'Synchronizes inventory across warehouses and updates fulfillment state.',
  );
  const inventoryV1 = await ensureVersion({
    workflow: inventoryWorkflow,
    organizationId: orgA.id,
    versionNumber: 1,
    status: WorkflowVersionStatus.PUBLISHED,
    publishedAt: new Date('2026-03-01T09:30:00.000Z'),
  });
  const inventoryTasks = await ensureParallelTasks(inventoryV1);
  const inventoryV1Published = await publishVersion(
    inventoryV1,
    new Date('2026-03-01T09:30:00.000Z'),
  );
  workflowData.inventorySynchronization = {
    workflow: inventoryWorkflow,
    versions: { v1: inventoryV1Published },
    tasks: { v1: inventoryTasks },
  };

  const cyclicWorkflow = await ensureWorkflow(
    orgA.id,
    'Cyclic Publishing Rejection',
    'Draft fixture containing a circular dependency for publishing tests.',
  );
  const cyclicV1 = await ensureVersion({
    workflow: cyclicWorkflow,
    organizationId: orgA.id,
    versionNumber: 1,
    status: WorkflowVersionStatus.DRAFT,
  });
  const cyclicTasks = await ensureCyclicTasks(cyclicV1);
  workflowData.cyclicPublishingRejection = {
    workflow: cyclicWorkflow,
    versions: { v1: cyclicV1 },
    tasks: { v1: cyclicTasks },
  };

  const archivedWorkflow = await ensureWorkflow(
    orgA.id,
    'Legacy Billing',
    'Archived workflow retained for immutability and history tests.',
  );
  await prisma.workflow.updateMany({
    where: { id: archivedWorkflow.id, organizationId: orgA.id },
    data: { archivedAt: new Date('2026-04-01T08:00:00.000Z') },
  });
  const archivedVersion = await ensureVersion({
    workflow: archivedWorkflow,
    organizationId: orgA.id,
    versionNumber: 1,
    status: WorkflowVersionStatus.PUBLISHED,
    publishedAt: new Date('2025-12-01T08:00:00.000Z'),
  });
  const archivedTasks = await ensureLinearTasks(archivedVersion);
  const archivedVersionPublished = await publishVersion(
    archivedVersion,
    new Date('2025-12-01T08:00:00.000Z'),
  );
  const archivedStatusV2 = await ensureVersion({
    workflow: archivedWorkflow,
    organizationId: orgA.id,
    versionNumber: 2,
    status: WorkflowVersionStatus.ARCHIVED,
  });
  workflowData.legacyBilling = {
    workflow: {
      ...archivedWorkflow,
      archivedAt: new Date('2026-04-01T08:00:00.000Z'),
    },
    versions: { v1: archivedVersionPublished, v2: archivedStatusV2 },
    tasks: { v1: archivedTasks },
  };

  const globexWorkflow = await ensureWorkflow(
    orgB.id,
    'Globex Incident Response',
    'Organization-B isolation fixture for cross-tenant testing.',
  );
  const globexV1 = await ensureVersion({
    workflow: globexWorkflow,
    organizationId: orgB.id,
    versionNumber: 1,
    status: WorkflowVersionStatus.PUBLISHED,
    publishedAt: new Date('2026-03-15T14:00:00.000Z'),
  });
  const globexTasks = await ensureLinearTasks(globexV1);
  const globexV1Published = await publishVersion(
    globexV1,
    new Date('2026-03-15T14:00:00.000Z'),
  );
  workflowData.globexIncidentResponse = {
    workflow: globexWorkflow,
    versions: { v1: globexV1Published },
    tasks: { v1: globexTasks },
  };

  const workerEchoWorkflow = await ensureWorkflow(
    orgA.id,
    'Worker Echo Verification',
    'Published parallel tasks handled by the registered example.echo worker handler.',
  );
  const workerEchoFixture = await ensurePublishedFixture({
    workflow: workerEchoWorkflow,
    organizationId: orgA.id,
    publishedAt: new Date('2026-04-15T09:00:00.000Z'),
    specs: [
      {
        taskKey: 'echo-alpha',
        name: 'Echo Alpha',
        description: 'Echoes its configuration through the worker.',
        handlerKey: 'example.echo',
        configuration: { message: 'alpha', sequence: 1 },
        timeoutSeconds: 30,
        maxAttempts: 2,
      },
      {
        taskKey: 'echo-beta',
        name: 'Echo Beta',
        description: 'Second parallel task handled by the worker.',
        handlerKey: 'example.echo',
        configuration: { message: 'beta', sequence: 2 },
        timeoutSeconds: 30,
        maxAttempts: 2,
      },
    ],
  });
  workflowData.workerEchoVerification = {
    workflow: workerEchoWorkflow,
    versions: { v1: workerEchoFixture.version },
    tasks: { v1: workerEchoFixture.tasks },
  };

  const workerFailureWorkflow = await ensureWorkflow(
    orgA.id,
    'Worker Failure Verification',
    'Published task using the registered example.fail handler to verify failed task and workflow outcomes.',
  );
  const workerFailureFixture = await ensurePublishedFixture({
    workflow: workerFailureWorkflow,
    organizationId: orgA.id,
    publishedAt: new Date('2026-04-16T09:00:00.000Z'),
    specs: [
      {
        taskKey: 'missing-handler',
        name: 'Simulated Failure',
        description:
          'Fails through the registered example.fail worker handler.',
        handlerKey: 'example.fail',
        configuration: { expect: 'failure' },
        timeoutSeconds: 30,
        maxAttempts: 1,
      },
    ],
  });
  workflowData.workerFailureVerification = {
    workflow: workerFailureWorkflow,
    versions: { v1: workerFailureFixture.version },
    tasks: { v1: workerFailureFixture.tasks },
  };

  const workerDependencyWorkflow = await ensureWorkflow(
    orgA.id,
    'Worker Dependency Verification',
    'Published linear workflow verifying that a dependent task runs only after its predecessor completes.',
  );
  const workerDependencyFixture = await ensurePublishedFixture({
    workflow: workerDependencyWorkflow,
    organizationId: orgA.id,
    publishedAt: new Date('2026-04-17T09:00:00.000Z'),
    specs: [
      {
        taskKey: 'dependency-first',
        name: 'Dependency First',
        description:
          'Predecessor task that must complete before its successor runs.',
        handlerKey: 'example.echo',
        configuration: { message: 'first', sequence: 1 },
        timeoutSeconds: 30,
        maxAttempts: 1,
      },
      {
        taskKey: 'dependency-second',
        name: 'Dependency Second',
        description: 'Successor task released after its predecessor completes.',
        handlerKey: 'example.echo',
        configuration: { message: 'second', sequence: 2 },
        timeoutSeconds: 30,
        maxAttempts: 1,
      },
    ],
    dependencies: [['dependency-first', 'dependency-second']],
  });
  workflowData.workerDependencyVerification = {
    workflow: workerDependencyWorkflow,
    versions: { v1: workerDependencyFixture.version },
    tasks: { v1: workerDependencyFixture.tasks },
  };

  const workerApprovalWorkflow = await ensureWorkflow(
    orgA.id,
    'Worker Approval Verification',
    'Published approval gate with SUCCESS and FAILURE branches for pause, resume, cancel, and approval decisions.',
  );
  const workerApprovalFixture = await ensurePublishedFixture({
    workflow: workerApprovalWorkflow,
    organizationId: orgA.id,
    publishedAt: new Date('2026-04-18T09:00:00.000Z'),
    specs: [
      {
        taskKey: 'approval-gate',
        name: 'Approval Gate',
        description:
          'Waits for an OWNER or ADMIN approval decision without holding a worker lease.',
        handlerKey: 'approval.gate',
        configuration: {},
        timeoutSeconds: 30,
        maxAttempts: 1,
      },
      {
        taskKey: 'approval-follow-up',
        name: 'Approval Follow-up',
        description: 'Runs only when the approval gate is approved.',
        handlerKey: 'example.echo',
        configuration: { message: 'approved', sequence: 3 },
        timeoutSeconds: 30,
        maxAttempts: 1,
      },
      {
        taskKey: 'approval-rejected-path',
        name: 'Approval Rejected Path',
        description: 'Runs when the approval gate is rejected.',
        handlerKey: 'example.echo',
        configuration: { message: 'rejected-path', sequence: 4 },
        timeoutSeconds: 30,
        maxAttempts: 1,
      },
    ],
    dependencies: [
      ['approval-gate', 'approval-follow-up', 'SUCCESS'],
      ['approval-gate', 'approval-rejected-path', 'FAILURE'],
    ],
  });
  workflowData.workerApprovalVerification = {
    workflow: workerApprovalWorkflow,
    versions: { v1: workerApprovalFixture.version },
    tasks: { v1: workerApprovalFixture.tasks },
  };

  const workerBranchingWorkflow = await ensureWorkflow(
    orgA.id,
    'Worker Branching Verification',
    'Published conditional branches verifying FAILURE, ALWAYS, SKIPPED, and AND join semantics.',
  );
  const workerBranchingFixture = await ensurePublishedFixture({
    workflow: workerBranchingWorkflow,
    organizationId: orgA.id,
    publishedAt: new Date('2026-04-19T09:00:00.000Z'),
    specs: [
      {
        taskKey: 'branch-root',
        name: 'Branch Root',
        description:
          'Fails terminally so failure and always branches are selected.',
        handlerKey: 'example.fail',
        configuration: { expect: 'failure' },
        timeoutSeconds: 30,
        maxAttempts: 1,
      },
      {
        taskKey: 'branch-success',
        name: 'Branch Success',
        description: 'SUCCESS branch skipped when the root fails.',
        handlerKey: 'example.echo',
        configuration: { message: 'success-skipped', sequence: 5 },
        timeoutSeconds: 30,
        maxAttempts: 1,
      },
      {
        taskKey: 'branch-failure',
        name: 'Branch Failure',
        description: 'FAILURE branch selected when the root fails.',
        handlerKey: 'example.echo',
        configuration: { message: 'failure-selected', sequence: 6 },
        timeoutSeconds: 30,
        maxAttempts: 1,
      },
      {
        taskKey: 'branch-always',
        name: 'Branch Always',
        description:
          'ALWAYS branch selected after any terminal predecessor outcome.',
        handlerKey: 'example.echo',
        configuration: { message: 'always-selected', sequence: 7 },
        timeoutSeconds: 30,
        maxAttempts: 1,
      },
      {
        taskKey: 'branch-join',
        name: 'Branch Join',
        description:
          'AND join that runs only after both selected branches complete.',
        handlerKey: 'example.echo',
        configuration: { message: 'join-completed', sequence: 8 },
        timeoutSeconds: 30,
        maxAttempts: 1,
      },
    ],
    dependencies: [
      ['branch-root', 'branch-success', 'SUCCESS'],
      ['branch-root', 'branch-failure', 'FAILURE'],
      ['branch-root', 'branch-always', 'ALWAYS'],
      ['branch-failure', 'branch-join', 'SUCCESS'],
      ['branch-always', 'branch-join', 'SUCCESS'],
    ],
  });
  workflowData.workerBranchingVerification = {
    workflow: workerBranchingWorkflow,
    versions: { v1: workerBranchingFixture.version },
    tasks: { v1: workerBranchingFixture.tasks },
  };

  const output = {
    password: PASSWORD,
    users: {
      ownerA: { id: ownerA.id, email: ownerA.email },
      memberA: { id: memberA.id, email: memberA.email },
      ownerB: { id: ownerB.id, email: ownerB.email },
    },
    organizations: {
      acmeOperations: { id: orgA.id, slug: orgA.slug },
      globexServices: { id: orgB.id, slug: orgB.slug },
    },
    workflows: serializeWorkflowData(workflowData),
  };

  await mkdir('test-data', { recursive: true });
  await writeFile(
    'test-data/manual-api-seed-output.json',
    `${JSON.stringify(output, null, 2)}\n`,
  );

  const environmentValues = Object.entries({
    baseUrl: 'http://localhost:3030',
    noCookieBaseUrl: 'http://127.0.0.1:3030',
    schedulerHealthUrl: 'http://127.0.0.1:3031',
    workerHealthUrl: 'http://127.0.0.1:3032',
    ownerAEmail: ownerA.email,
    memberAEmail: memberA.email,
    ownerBEmail: ownerB.email,
    password: PASSWORD,
    acmeOrganizationId: orgA.id,
    globexOrganizationId: orgB.id,
    orderWorkflowId: orderWorkflow.id,
    orderV1Id: orderV1.id,
    orderV2Id: orderV2.id,
    orderV3Id: orderV3.id,
    orderV4Id: orderV4.id,
    inventoryWorkflowId: inventoryWorkflow.id,
    cyclicWorkflowId: cyclicWorkflow.id,
    cyclicV1Id: cyclicV1.id,
    archivedWorkflowId: archivedWorkflow.id,
    archivedV1Id: archivedVersion.id,
    archivedV2Id: archivedStatusV2.id,
    globexWorkflowId: globexWorkflow.id,
    globexV1Id: globexV1.id,
    workerEchoWorkflowId: workerEchoWorkflow.id,
    workerEchoV1Id: workerEchoFixture.version.id,
    workerFailureWorkflowId: workerFailureWorkflow.id,
    workerFailureV1Id: workerFailureFixture.version.id,
    workerDependencyWorkflowId: workerDependencyWorkflow.id,
    workerDependencyV1Id: workerDependencyFixture.version.id,
    workerApprovalWorkflowId: workerApprovalWorkflow.id,
    workerApprovalV1Id: workerApprovalFixture.version.id,
    workerBranchingWorkflowId: workerBranchingWorkflow.id,
    workerBranchingV1Id: workerBranchingFixture.version.id,
  }).map(([key, value]) => ({
    key,
    value,
    enabled: true,
  }));
  await writeFile(
    'test-data/manual-api.postman_environment.json',
    `${JSON.stringify(
      {
        id: 'flowforge-manual-api',
        name: 'FlowForge Manual API',
        values: environmentValues,
        _postman_variable_scope: 'environment',
      },
      null,
      2,
    )}\n`,
  );

  console.log(JSON.stringify(output, null, 2));
  console.log(
    '\nPostman environment: test-data/manual-api.postman_environment.json',
  );
}

async function ensureWorkflow(organizationId, name, description) {
  const existing = await prisma.workflow.findFirst({
    where: { organizationId, name },
  });
  if (existing) {
    return existing;
  }
  return prisma.workflow.create({
    data: { organizationId, name, description },
  });
}

async function ensureVersion({
  workflow,
  organizationId,
  versionNumber,
  status,
  publishedAt,
}) {
  const existing = await prisma.workflowVersion.findFirst({
    where: {
      workflowId: workflow.id,
      organizationId,
      versionNumber,
    },
  });
  if (existing) {
    return existing;
  }

  if (status === WorkflowVersionStatus.PUBLISHED) {
    return prisma.workflowVersion.create({
      data: {
        workflowId: workflow.id,
        organizationId,
        versionNumber,
        status: WorkflowVersionStatus.DRAFT,
      },
    });
  }

  return prisma.workflowVersion.create({
    data: {
      workflowId: workflow.id,
      organizationId,
      versionNumber,
      status,
    },
  });
}

async function publishVersion(version, publishedAt) {
  if (version.status === WorkflowVersionStatus.PUBLISHED) {
    return version;
  }
  await prisma.workflowVersion.update({
    where: { id: version.id },
    data: {
      status: WorkflowVersionStatus.PUBLISHED,
      publishedAt,
    },
  });
  return prisma.workflowVersion.findUniqueOrThrow({
    where: { id: version.id },
  });
}

async function ensurePublishedFixture({
  workflow,
  organizationId,
  publishedAt,
  specs,
  dependencies = [],
}) {
  // Published versions are immutable. Reuse an existing published version
  // only when its tasks and dependencies match the fixture; otherwise create
  // and publish the next version so reruns can upgrade older seed data.
  const versions = await prisma.workflowVersion.findMany({
    where: { workflowId: workflow.id, organizationId },
    orderBy: { versionNumber: 'desc' },
  });
  for (const version of versions) {
    if (version.status !== WorkflowVersionStatus.PUBLISHED) continue;
    const tasks = await prisma.taskDefinition.findMany({
      where: { workflowVersionId: version.id },
    });
    const dependencyRows = await prisma.taskDependency.findMany({
      where: { workflowVersionId: version.id },
      select: {
        predecessorTaskId: true,
        dependentTaskId: true,
        condition: true,
      },
    });
    const tasksByKey = new Map(tasks.map((task) => [task.taskKey, task]));
    const keysById = new Map(tasks.map((task) => [task.id, task.taskKey]));
    const existingDependencies = dependencyRows
      .map(
        (row) =>
          `${keysById.get(row.predecessorTaskId)}->${keysById.get(row.dependentTaskId)}:${row.condition}`,
      )
      .sort();
    const expectedDependencies = dependencies
      .map(
        ([predecessor, dependent, condition = DependencyCondition.SUCCESS]) =>
          `${predecessor}->${dependent}:${condition}`,
      )
      .sort();
    const matches =
      tasks.length === specs.length &&
      specs.every((spec) => {
        const task = tasksByKey.get(spec.taskKey);
        return (
          task &&
          task.handlerKey === spec.handlerKey &&
          JSON.stringify(task.configuration) ===
            JSON.stringify(spec.configuration)
        );
      }) &&
      existingDependencies.length === expectedDependencies.length &&
      existingDependencies.every(
        (dependency, index) => dependency === expectedDependencies[index],
      );
    if (matches) {
      return { version, tasks };
    }
  }

  const nextVersionNumber = versions[0]?.versionNumber ?? 0;
  const version = await ensureVersion({
    workflow,
    organizationId,
    versionNumber: nextVersionNumber + 1,
    status: WorkflowVersionStatus.PUBLISHED,
    publishedAt,
  });
  const tasks = await ensureTasks(version, specs, dependencies);
  return {
    version: await publishVersion(version, publishedAt),
    tasks,
  };
}

async function ensureTasks(version, specs, dependencies = []) {
  const existingCount = await prisma.taskDefinition.count({
    where: { workflowVersionId: version.id },
  });
  if (existingCount > 0) {
    return prisma.taskDefinition.findMany({
      where: { workflowVersionId: version.id },
    });
  }

  if (version.status === WorkflowVersionStatus.PUBLISHED) {
    const tasks = await prisma.taskDefinition.count({
      where: { workflowVersionId: version.id },
    });
    if (tasks === 0) {
      throw new Error(
        `Cannot seed tasks for PUBLISHED version ${version.id}; tasks must be created before publication`,
      );
    }
  }

  const created = [];
  for (const spec of specs) {
    created.push(
      await prisma.taskDefinition.create({
        data: {
          workflowVersionId: version.id,
          taskKey: spec.taskKey,
          name: spec.name,
          description: spec.description ?? null,
          handlerKey: spec.handlerKey,
          configuration: spec.configuration,
          timeoutSeconds: spec.timeoutSeconds ?? null,
          maxAttempts: spec.maxAttempts ?? 3,
          retryInitialDelaySeconds: spec.retryInitialDelaySeconds ?? 5,
          retryMaxDelaySeconds: spec.retryMaxDelaySeconds ?? 300,
          retryBackoffMultiplier: spec.retryBackoffMultiplier ?? 2,
          retryJitterRatio: spec.retryJitterRatio ?? 0.2,
        },
      }),
    );
  }

  const byKey = new Map(created.map((task) => [task.taskKey, task]));
  if (dependencies.length > 0) {
    await prisma.taskDependency.createMany({
      data: dependencies.map(
        ([
          predecessor,
          dependent,
          condition = DependencyCondition.SUCCESS,
        ]) => ({
          workflowVersionId: version.id,
          predecessorTaskId: byKey.get(predecessor).id,
          dependentTaskId: byKey.get(dependent).id,
          condition,
        }),
      ),
    });
  }
  return created;
}

const linearSpecs = [
  {
    taskKey: 'validate-order',
    name: 'Validate Order',
    description: 'Validate customer, billing, and shipping data.',
    handlerKey: 'example.echo',
    configuration: { requireBilling: true },
    timeoutSeconds: 30,
    maxAttempts: 3,
  },
  {
    taskKey: 'check-inventory',
    name: 'Check Inventory',
    description: 'Reserve stock for the order.',
    handlerKey: 'example.echo',
    configuration: { warehouse: 'primary' },
    timeoutSeconds: 60,
    maxAttempts: 4,
  },
  {
    taskKey: 'process-payment',
    name: 'Process Payment',
    description: 'Capture payment for the order.',
    handlerKey: 'example.echo',
    configuration: { currency: 'USD' },
    maxAttempts: 5,
  },
  {
    taskKey: 'send-invoice',
    name: 'Send Invoice',
    description: 'Generate and send the invoice.',
    handlerKey: 'example.echo',
    configuration: { format: 'pdf' },
  },
];

async function ensureLinearTasks(version) {
  if (version.status === WorkflowVersionStatus.PUBLISHED) {
    const existing = await prisma.taskDefinition.findMany({
      where: { workflowVersionId: version.id },
    });
    if (existing.length > 0) {
      return existing;
    }
  }
  if (version.status === WorkflowVersionStatus.PUBLISHED) {
    throw new Error(
      `PUBLISHED version ${version.id} cannot be seeded with tasks in a repeat run`,
    );
  }
  const tasks = await ensureTasks(version, linearSpecs, [
    ['validate-order', 'check-inventory'],
    ['check-inventory', 'process-payment'],
    ['process-payment', 'send-invoice'],
  ]);
  return tasks;
}

async function ensureDiamondTasks(version) {
  const specs = linearSpecs.slice(0, 4);
  return ensureTasks(version, specs, [
    ['validate-order', 'check-inventory'],
    ['validate-order', 'process-payment'],
    ['check-inventory', 'send-invoice'],
    ['process-payment', 'send-invoice'],
  ]);
}

async function ensureParallelTasks(version) {
  const specs = [
    {
      taskKey: 'fetch-erp',
      name: 'Fetch ERP Inventory',
      handlerKey: 'example.echo',
      configuration: { endpoint: 'erp-primary' },
    },
    {
      taskKey: 'fetch-wms',
      name: 'Fetch WMS Inventory',
      handlerKey: 'example.echo',
      configuration: { endpoint: 'wms-primary' },
    },
    {
      taskKey: 'merge-inventory',
      name: 'Merge Inventory',
      handlerKey: 'example.echo',
      configuration: { strategy: 'latest' },
    },
  ];
  return ensureTasks(version, specs, []);
}

async function ensureCyclicTasks(version) {
  const specs = [
    {
      taskKey: 'cycle-a',
      name: 'Cycle A',
      handlerKey: 'test.cycle-a',
      configuration: { scenario: 'cyclic' },
    },
    {
      taskKey: 'cycle-b',
      name: 'Cycle B',
      handlerKey: 'test.cycle-b',
      configuration: { scenario: 'cyclic' },
    },
  ];
  return ensureTasks(version, specs, [
    ['cycle-a', 'cycle-b'],
    ['cycle-b', 'cycle-a'],
  ]);
}

function serializeWorkflowData(workflowData) {
  return Object.fromEntries(
    Object.entries(workflowData).map(([key, value]) => [
      key,
      {
        workflowId: value.workflow.id,
        archivedAt: value.workflow.archivedAt ?? null,
        versions: Object.fromEntries(
          Object.entries(value.versions).map(([name, version]) => [
            name,
            {
              id: version.id,
              versionNumber: version.versionNumber,
              status: version.status,
            },
          ]),
        ),
        tasks: Object.fromEntries(
          Object.entries(value.tasks).map(([name, tasks]) => [
            name,
            tasks.map((task) => ({
              id: task.id,
              taskKey: task.taskKey,
            })),
          ]),
        ),
      },
    ]),
  );
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
