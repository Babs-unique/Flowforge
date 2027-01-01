import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../src/generated/prisma/client.js';
import type { PrismaService } from '../../src/prisma/services/prisma.service.js';
import { TaskExecutionService } from '../../src/worker/execution/task-execution.service.js';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error('DATABASE_URL is required');
}

const [taskExecutionId, rawAttemptNumber, ...reasonParts] =
  process.argv.slice(2);
const attemptNumber = Number(rawAttemptNumber);
const reason = reasonParts.join(' ').trim() || 'operator reconciliation';

if (
  !taskExecutionId ||
  !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    taskExecutionId,
  ) ||
  !Number.isInteger(attemptNumber) ||
  attemptNumber < 1
) {
  console.error(
    'Usage: npm run worker:reconcile-attempt -- <taskExecutionId> <attemptNumber> [reason]',
  );
  process.exitCode = 1;
} else {
  const prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString }),
  });
  try {
    const service = new TaskExecutionService(
      prisma as unknown as PrismaService,
    );
    const reconciled = await service.reconcileOrphanedAttempt(
      taskExecutionId,
      attemptNumber,
      reason,
    );
    if (!reconciled) {
      console.error(
        `No matching RUNNING task execution and attempt ${attemptNumber} were found for ${taskExecutionId}.`,
      );
      process.exitCode = 1;
    } else {
      console.log(
        `Reconciled orphaned attempt ${attemptNumber} for task execution ${taskExecutionId} as failed/timed out.`,
      );
    }
  } finally {
    await prisma.$disconnect();
  }
}
